// Kivo — сервер мессенджера. Нужен только Node.js 20+, сторонних пакетов нет.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { sendMail } = require('./mail');
const { askAI } = require('./ai');
/* ---------------- Настройки ---------------- */
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
}
}
const env = process.env;
const PORT = Number(env.PORT || 3000);
const DATA = path.resolve(env.DATA_DIR || path.join(__dirname, 'data'));
const FILES = path.join(DATA, 'files');
const PUBLIC = path.join(__dirname, 'public');
const MAX_FILE = Number(env.MAX_FILE_MB || 50) * 1024 * 1024;
const USER_QUOTA = Number(env.USER_QUOTA_MB || 1024) * 1024 * 1024;
const SMTP_READY = !!(env.SMTP_USER && env.SMTP_PASS);
const DEV_SHOW_CODE = env.DEV_SHOW_CODE === '1';
const UPSTASH_URL = (env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = env.UPSTASH_REDIS_REST_TOKEN || '';
const UPSTASH_READY = !!(UPSTASH_URL && UPSTASH_TOKEN);
const BOT = 'bot';
const COLORS = ['#e91e63', '#9c27b0', '#673ab7', '#3f51b5', '#2196f3', '#009688', '#4caf50', '#ff9800', '#f44336'];
fs.mkdirSync(FILES, { recursive: true });
/* ---------------- Хранилище (Облачный Redis + локальный кэш) ---------------- */
const DB_FILE = path.join(DATA, 'db.json');
let db = fs.existsSync(DB_FILE)
? JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))
: { users: {}, sessions: {}, chats: {}, files: {}, statuses: {}, seq: 0 };
function ensureDbShape() {
if (!db || typeof db !== 'object') db = {};
if (!db.statuses) db.statuses = {};
if (!db.files) db.files = {};
if (!db.users) db.users = {};
if (!db.chats) db.chats = {};
if (!db.sessions) db.sessions = {};
if (typeof db.seq !== 'number') db.seq = 0;
}
ensureDbShape();
async function loadCloudDb() {
  if (!UPSTASH_READY) return;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${UPSTASH_URL}/get/kivo_db`, {
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data && typeof data.result === 'string' && data.result.startsWith('{')) {
        db = JSON.parse(data.result);
        ensureDbShape();
        fs.writeFileSync(DB_FILE, JSON.stringify(db), { mode: 0o600 });
        console.log('База данных успешно загружена из облака Upstash');
      } else {
        console.log('Облачная база Upstash пуста, создаём новую');
      }
      return;
    } catch (e) {
      lastError = e;
      console.error(`[Upstash загрузка] попытка ${attempt}/3:`, e.message);
      if (attempt < 3) await new Promise(r => setTimeout(r, 1500));
    }
  }
  // Не запускаемся с пустой базой: иначе первое же сохранение затрёт облачные данные
  throw new Error('Не удалось загрузить базу из Upstash: ' + lastError.message);
}
let saveTimer = null;
let cloudSyncPromise = null;
let cloudSyncQueued = false;
// Возвращает промис, который завершится, когда все накопленные изменения уйдут в облако
function syncCloudDb() {
  if (!UPSTASH_READY) return Promise.resolve();
  if (cloudSyncPromise) { cloudSyncQueued = true; return cloudSyncPromise; }
  cloudSyncPromise = (async () => {
    try {
      do {
        cloudSyncQueued = false;
        const res = await fetch(`${UPSTASH_URL}/set/kivo_db`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'text/plain; charset=utf-8' },
          body: JSON.stringify(db),
          signal: AbortSignal.timeout(15000)
        });
        if (!res.ok) console.error('[Upstash сохранение]', res.status, await res.text());
      } while (cloudSyncQueued);
    } catch (e) {
      console.error('[Upstash сохранение]', e.message);
    } finally {
      cloudSyncPromise = null;
    }
  })();
  return cloudSyncPromise;
}
function flush() {
clearTimeout(saveTimer); saveTimer = null;
fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db), { mode: 0o600 });
fs.renameSync(DB_FILE + '.tmp', DB_FILE);
syncCloudDb();
}
const save = () => { if (!saveTimer) saveTimer = setTimeout(flush, 300); };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { flush(); await syncCloudDb(); process.exit(0); });
/* ---------------- Вспомогательное ---------------- */
const id = (n = 12) => crypto.randomBytes(n).toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const has = (obj, key) => typeof key === 'string' && Object.hasOwn(obj, key);
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (message, status = 400) => { throw new HttpError(status, message); };
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const buckets = new Map();
function limit(key, max, windowMs, message = 'Слишком много запросов, подождите немного') {
const t = Date.now();
const list = (buckets.get(key) || []).filter(x => t - x < windowMs);
if (list.length >= max) bad(message, 429);
list.push(t); buckets.set(key, list);
}
const clientIp = req => (env.TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress;
function json(res, status, data, headers = {}) {
res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
res.end(JSON.stringify(data));
}
async function readJson(req, max = 64 * 1024) {
if (!String(req.headers['content-type']).startsWith('application/json')) bad('Ожидается JSON', 415);
const chunks = []; let size = 0;
for await (const c of req) { size += c.length; if (size > max) bad('Слишком большой запрос', 413); chunks.push(c); }
try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (v && typeof v === 'object') return v; } catch {}
return bad('Некорректный JSON');
}
function normalizePhone(raw) {
let d = String(raw ?? '').replace(/\D/g, '');
if (d.length === 11 && d.startsWith('8') && !String(raw).trim().startsWith('+')) d = '7' + d.slice(1);
if (d.length < 10 || d.length > 15) bad('Введите номер телефона полностью, с кодом страны');
return '+' + d;
}
function normalizeEmail(raw) {
const e = String(raw ?? '').trim().toLowerCase();
if (e.length > 100 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(e)) bad('Проверьте адрес почты');
if (env.ALLOW_ANY_EMAIL !== '1' && !/@(gmail|googlemail)\.com$/.test(e)) bad('Нужен адрес Google (@gmail.com)');
return e;
}
function findAccount(phone, email) {
const users = Object.values(db.users);
const byPhone = users.find(u => u.phone === phone), byEmail = users.find(u => u.email === email);
if (byPhone !== byEmail) bad('Этот номер или почта уже используются в другой паре. Введите те же данные, что при регистрации.', 409);
return byPhone;
}
/* ---------------- Авторизация по коду на почту ---------------- */
const pending = new Map();
async function requestCode(req, res) {
const body = await readJson(req);
const name = clean(body.name, 30);
if (name.length < 2) bad('Введите имя');
const phone = normalizePhone(body.phone), email = normalizeEmail(body.email);
findAccount(phone, email);
if (!SMTP_READY && !DEV_SHOW_CODE) bad('На сервере не настроена отправка почты (SMTP_USER и SMTP_PASS в .env)', 503);
limit('ip:' + clientIp(req), 15, 3600e3);
limit('wait:' + email, 1, Number(env.CODE_COOLDOWN_SEC || 60) * 1000, 'Новый код можно запросить через минуту');
limit('mail:' + email, 6, 3600e3);
limit('mail-all', Number(env.MAIL_DAILY_LIMIT || 300), 86400e3, 'Достигнут дневной лимит писем');
const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
const requestId = id(24);
if (SMTP_READY) {
try {
await sendMail({
host: env.SMTP_HOST || 'smtp.gmail.com', port: Number(env.SMTP_PORT || 465),
user: env.SMTP_USER, pass: env.SMTP_PASS.replace(/\s/g, ''), to: email,
subject: 'Код входа в Kivo',
text: `Ваш код входа в Kivo: ${code}\n\nКод действует 10 минут. Никому его не сообщайте.\nЕсли вы не запрашивали код, просто удалите это письмо.`
});
} catch (e) {
console.error('[почта]', e.message);
buckets.delete('wait:' + email);
bad('Не удалось отправить письмо. Проверьте настройки почты на сервере.', 502);
}
} else console.log(`[DEV] Код для ${email}: ${code}`);
for (const [k, p] of pending) if (p.email === email || p.expires < Date.now()) pending.delete(k);
pending.set(requestId, { name, phone, email, hash: sha(requestId + code), tries: 0, expires: Date.now() + 600e3 });
json(res, 200, { requestId, sentTo: email, dev: !SMTP_READY });
}
const cookie = (req, value, age) => `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}` +
(req.headers['x-forwarded-proto'] === 'https' || env.COOKIE_SECURE === '1' ? '; Secure' : '');
async function verifyCode(req, res) {
const body = await readJson(req);
limit('verify:' + clientIp(req), 40, 600e3);
const p = pending.get(String(body.requestId));
if (!p || p.expires < Date.now()) bad('Код устарел, запросите новый');
if (sha(String(body.requestId) + String(body.code).trim()) !== p.hash) {
if (++p.tries >= 5) { pending.delete(String(body.requestId)); bad('Слишком много попыток, запросите новый код'); }
bad('Неверный код');
}
pending.delete(String(body.requestId));
let user = findAccount(p.phone, p.email);
if (!user) {
const uid = id();
user = db.users[uid] = { id: uid, name: p.name, phone: p.phone, email: p.email, color: COLORS[crypto.randomInt(COLORS.length)] };
const chatId = id();
db.chats[chatId] = { id: chatId, type: 'bot', members: [uid], messages: [], read: {} };
addMessage(db.chats[chatId], BOT, 'text', { text: `Привет, ${user.name}! Я помощник Kivo 🤖\nСпросите, как начать чат, отправить файл или позвонить по видео.` });
} else user.name = p.name;
const token = id(32);
  db.sessions[sha(token)] = { userId: user.id, expires: Date.now() + 90 * 86400e3 };
  save();
  json(res, 200, { ok: true }, { 'set-cookie': cookie(req, token, 90 * 86400) });
}

function auth(req) {
  const token = String(req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-f0-9]{64})/)?.[1];
  const s = token && db.sessions[sha(token)];
  if (!s || s.expires < Date.now() || !has(db.users, s.userId)) bad('Нужно войти', 401);
  return { user: db.users[s.userId], key: sha(token) };
}

/* ---------------- События в реальном времени (SSE) ---------------- */
const streams = new Map();
const online = uid => streams.has(uid);
function emit(uid, event, data, exceptClient) {
  for (const r of streams.get(uid) || []) if (r.clientId !== exceptClient || !exceptClient) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
const contactsOf = uid => new Set(Object.values(db.chats).filter(c => c.members.includes(uid)).flatMap(c => c.members).filter(x => x !== uid));
const publicUser = u => ({ id: u.id, name: u.name, phone: u.phone, color: u.color, online: online(u.id), lastSeen: u.lastSeen || null, username: u.username || '', about: u.about || '', avatarId: u.avatarId || null });
const presence = uid => { const u = db.users[uid]; for (const other of contactsOf(uid)) emit(other, 'presence', { userId: uid, online: online(uid), lastSeen: u?.lastSeen || null }); };

function openStream(req, res, user, key, url) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  res.clientId = clean(url.searchParams.get('client'), 40);
  res.sessionKey = key;
  res.write('retry: 2000\n\nevent: ready\ndata: {}\n\n');
  if (!streams.has(user.id)) streams.set(user.id, new Set());
  const set = streams.get(user.id);
  set.add(res);
  if (set.size > 6) set.values().next().value.end();
  if (set.size === 1) presence(user.id);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  res.on('close', () => {
    clearInterval(ping); set.delete(res);
    if (!set.size && streams.get(user.id) === set) {
      streams.delete(user.id); user.lastSeen = Date.now(); save(); presence(user.id);
      setTimeout(() => { if (!online(user.id)) for (const c of calls.values()) if (c.from === user.id || c.to === user.id) finishCall(c, user.id); }, 15000);
    }
  });
}

/* ---------------- Чаты и сообщения ---------------- */
function addMessage(chat, from, type, extra) {
  const m = { id: id(), seq: ++db.seq, from, type, ts: Date.now(), reactions: {}, ...extra };
  chat.messages.push(m);
  save();
  for (const uid of chat.members) emit(uid, 'message', { chatId: chat.id, message: m });
  return m;
}
function chatView(c) {
  return { id: c.id, type: c.type, title: c.title, color: c.color, avatarId: c.avatarId || null, createdBy: c.createdBy || c.members[0], members: c.members, read: c.read,
    messages: c.messages.slice(-100), more: c.messages.length > 100 };
}
function stateFor(user) {
  const chats = Object.values(db.chats).filter(c => c.members.includes(user.id));
  const ids = new Set([user.id, ...chats.flatMap(c => c.members)]);
  return {
    me: { ...publicUser(user), email: user.email },
    users: [...ids].map(i => publicUser(db.users[i])),
    chats: chats.map(chatView),
    statuses: activeStatuses(user.id),
    ice: iceServers(),
    maxFileMb: MAX_FILE / 1048576
  };
}
function announceChat(chat) {
  save();
  const users = chat.members.map(i => publicUser(db.users[i]));
  for (const uid of chat.members) emit(uid, 'chat', { chat: chatView(chat), users });
}
function myChat(user, chatId) {
  if (!has(db.chats, chatId) || !db.chats[chatId].members.includes(user.id)) bad('Чат не найден', 404);
  return db.chats[chatId];
}
const directBetween = (a, b) => Object.values(db.chats).find(c => c.type === 'direct' && c.members.includes(a) && c.members.includes(b) && a !== b);

const botQueue = new Map();
function botReply(chat) {
  const next = (botQueue.get(chat.id) || Promise.resolve()).then(async () => {
    const uid = chat.members[0];
    emit(uid, 'typing', { chatId: chat.id, userId: BOT });
    const history = [];
    for (const m of chat.messages.filter(m => m.type === 'text').slice(-12)) {
      const role = m.from === BOT ? 'assistant' : 'user';
      if (!history.length && role === 'assistant') continue;
      const last = history[history.length - 1];
      if (last?.role === role) last.content += '\n' + m.text; else history.push({ role, content: m.text });
    }
    if (history.at(-1)?.role !== 'user') return;
    const text = await askAI(history, env);
    chat.read[BOT] = db.seq;
    addMessage(chat, BOT, 'text', { text: text.slice(0, 4000) });
    emit(uid, 'read', { chatId: chat.id, userId: BOT, seq: db.seq });
  }).catch(e => console.error('[помощник]', e));
  botQueue.set(chat.id, next);
}

/* ---------------- Профили и статусы ---------------- */
const STATUS_TTL = 24 * 60 * 60 * 1000;
function activeStatuses(viewerId) {
  const now = Date.now();
  for (const [sid, status] of Object.entries(db.statuses || {})) {
    if (status.expiresAt <= now) delete db.statuses[sid];
  }
  return Object.values(db.statuses || {}).filter(s => {
    const owner = db.users[s.userId];
    return owner && (s.userId === viewerId || contactsOf(viewerId).has(s.userId));
  }).sort((a, b) => a.createdAt - b.createdAt).map(s => ({
    id: s.id, userId: s.userId, caption: s.caption, createdAt: s.createdAt,
    expiresAt: s.expiresAt, file: s.file, views: s.views.length,
    viewed: s.views.includes(viewerId), viewers: s.userId === viewerId ? s.views : undefined
  }));
}
function fileForOwner(fileId, userId) {
  if (!has(db.files, fileId) || db.files[fileId].owner !== userId) bad('Файл не найден', 404);
  return db.files[fileId];
}
function updateProfile(req, res, user, body) {
  const name = clean(body.name, 30);
  const username = clean(body.username, 24).replace(/^@/, '').toLowerCase();
  const about = clean(body.about, 139);
  if (name.length < 2) bad('Имя должно содержать минимум 2 символа');
  if (username && !/^[a-z0-9_]{3,24}$/.test(username)) bad('Никнейм: 3–24 символа, латинские буквы, цифры и _');
  if (username && Object.values(db.users).some(u => u.id !== user.id && String(u.username || '').toLowerCase() === username)) bad('Этот никнейм уже занят', 409);
  let avatarId = user.avatarId || null;
  if (body.avatarId !== undefined) {
    if (body.avatarId === null || body.avatarId === '') avatarId = null;
    else {
      const f = fileForOwner(String(body.avatarId), user.id);
      if (!/^image\//.test(f.mime)) bad('Аватар должен быть изображением');
      avatarId = f.id;
    }
  }
  user.name = name; user.username = username; user.about = about; user.avatarId = avatarId;
  save();
  const updated = publicUser(user);
  for (const other of contactsOf(user.id)) emit(other, 'profile', updated);
  return json(res, 200, { me: { ...updated, email: user.email } });
}
function createStatus(res, user, body) {
  limit('status:' + user.id, 20, 86400e3, 'Можно публиковать не более 20 статусов в сутки');
  const f = fileForOwner(String(body.fileId || ''), user.id);
  if (!/^image\//.test(f.mime) && !/^video\//.test(f.mime)) bad('Статус должен быть фото или видео');
  if (f.size > 16 * 1024 * 1024) bad('Размер статуса не должен превышать 16 МБ');
  if (!db.statuses) db.statuses = {};
  const status = { id: id(), userId: user.id, caption: clean(body.caption, 500), createdAt: Date.now(), expiresAt: Date.now() + STATUS_TTL,
    file: { id: f.id, name: f.name, mime: f.mime, size: f.size }, views: [] };
  db.statuses[status.id] = status; save();
  for (const uid of contactsOf(user.id)) emit(uid, 'status', { status: { ...status, views: 0, viewed: false } });
  json(res, 200, { status: { ...status, views: 0, viewed: false } });
}

/* ---------------- Файлы ---------------- */
const INLINE = /^(image\/(jpeg|png|gif|webp|heic|heif|avif|bmp)|video\/(mp4|webm|quicktime|3gpp|ogg)|audio\/(mpeg|mp4|ogg|webm|wav|aac|x-m4a))$/;
async function upload(req, res, user) {
  limit('up:' + user.id, 60, 600e3);
  let name = 'file';
  try { name = clean(decodeURIComponent(req.headers['x-file-name'] || 'file'), 150).replace(/[\\/]/g, '_') || 'file'; } catch {}
  const mime = String(req.headers['x-file-type'] || '').toLowerCase().split(';')[0].trim().slice(0, 100) || 'application/octet-stream';
  const used = Object.values(db.files).filter(f => f.owner === user.id).reduce((s, f) => s + f.size, 0);
  const max = Math.min(MAX_FILE, USER_QUOTA - used);
  const tooBig = `Файл слишком большой (до ${MAX_FILE / 1048576} МБ) или закончилось место`;
  if (Number(req.headers['content-length']) > max) bad(tooBig, 413);
  const fileId = id(16), target = path.join(FILES, fileId);
  let size = 0;
  const meter = new Transform({ transform(chunk, _, cb) { size += chunk.length; cb(size > max ? new HttpError(413, tooBig) : null, chunk); } });
  try { await pipeline(req, meter, fs.createWriteStream(target, { mode: 0o600 })); }
  catch (e) { fs.rm(target, { force: true }, () => {}); throw e; }
  if (!size) { fs.rm(target, { force: true }, () => {}); bad('Пустой файл'); }
  db.files[fileId] = { id: fileId, owner: user.id, name, mime, size };
  save();
  json(res, 200, { id: fileId, name, mime, size });
}
function download(req, res, user, fileId, forceSave) {
  if (!has(db.files, fileId)) bad('Файл не найден', 404);
  const f = db.files[fileId];
  const allowed = f.owner === user.id || Object.values(db.users).some(u => u.avatarId === fileId && (u.id === user.id || contactsOf(user.id).has(u.id))) || Object.values(db.chats).some(c => c.members.includes(user.id) && c.avatarId === fileId) || Object.values(db.statuses || {}).some(s => s.file?.id === fileId && (s.userId === user.id || contactsOf(user.id).has(s.userId))) || Object.values(db.chats).some(c => c.members.includes(user.id) && c.messages.some(m => m.file?.id === fileId));
  if (!allowed) bad('Файл не найден', 404);
  const filePath = path.join(FILES, fileId);
  if (!fs.existsSync(filePath)) bad('Файл не найден на сервере', 404);
  const inline = !forceSave && INLINE.test(f.mime);
  const headers = {
    'content-type': inline ? f.mime : 'application/octet-stream',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`,
    'accept-ranges': 'bytes', 'cache-control': 'private, max-age=86400',
    'content-security-policy': "default-src 'none'; sandbox"
  };
  let start = 0, end = f.size - 1, status = 200;
  const range = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(Number(range[2]), end); }
    else start = Math.max(0, f.size - Number(range[2]));
    if (start > end) { res.writeHead(416, { 'content-range': `bytes */${f.size}` }); return res.end(); }
    status = 206; headers['content-range'] = `bytes ${start}-${end}/${f.size}`;
  }
  headers['content-length'] = end - start + 1;
  res.writeHead(status, headers);
  pipeline(fs.createReadStream(filePath, { start, end }), res).catch(() => {});
}

/* ---------------- Звонки: передача сигналов WebRTC ---------------- */
const calls = new Map();
function iceServers() {
  const list = [{ urls: env.STUN_URL || 'stun:stun.l.google.com:19302' }];
  if (env.TURN_URL) list.push({ urls: env.TURN_URL.split(','), username: env.TURN_USER, credential: env.TURN_PASS });
  return list;
}
function finishCall(call, by, client) {
  if (!calls.delete(call.id)) return;
  clearTimeout(call.timer);
  for (const uid of [call.from, call.to]) emit(uid, 'signal', { type: 'end', callId: call.id, from: by }, uid === by ? client : null);
  const chat = db.chats[call.chatId];
  const sec = call.answered ? Math.round((Date.now() - call.answered) / 1000) : 0;
  const kind = call.video ? 'Видеозвонок' : 'Аудиозвонок';
  addMessage(chat, call.from, 'system', { text: call.answered
    ? `${kind} · ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`
    : `${kind}: без ответа` });
}
async function signal(req, res, user) {
  const b = await readJson(req, 256 * 1024);
  const client = clean(b.client, 40);
  if (b.type === 'offer') {
    limit('call:' + user.id, 20, 600e3);
    const chat = myChat(user, b.chatId);
    if (chat.type !== 'direct') bad('Звонки доступны только в личных чатах');
    const to = chat.members.find(x => x !== user.id);
    const callId = String(b.callId);
    if (!/^[a-f0-9]{16,40}$/.test(callId) || calls.has(callId)) bad('Некорректный звонок');
    if (!online(to)) { addMessage(chat, user.id, 'system', { text: (b.video ? 'Видеозвонок' : 'Аудиозвонок') + ': без ответа' }); bad('Собеседник сейчас не в сети', 409); }
    if ([...calls.values()].some(c => [c.from, c.to].some(x => x === to || x === user.id))) bad('Линия занята', 409);
    const call = { id: callId, chatId: chat.id, from: user.id, to, video: !!b.video, fromClient: client };
    call.timer = setTimeout(() => finishCall(call, null), 45000);
    calls.set(callId, call);
    emit(to, 'signal', { type: 'offer', callId, chatId: chat.id, from: user.id, video: call.video, data: b.data });
  } else {
    const call = calls.get(String(b.callId));
    if (!call || (user.id !== call.from && user.id !== call.to)) return json(res, 200, { ended: true });
    const peer = user.id === call.from ? call.to : call.from;
    if (b.type === 'answer') {
      if (user.id !== call.to || call.answered) bad('Звонок уже принят', 409);
      call.answered = Date.now(); call.toClient = client; clearTimeout(call.timer);
      emit(call.to, 'signal', { type: 'taken', callId: call.id }, client);
      emit(peer, 'signal', { type: 'answer', callId: call.id, data: b.data });
    } else if (b.type === 'ice') emit(peer, 'signal', { type: 'ice', callId: call.id, data: b.data });
    else if (b.type === 'end') finishCall(call, user.id, client);
    else bad('Неизвестный сигнал');
  }
  json(res, 200, { ok: true });
}

/* ---------------- Маршруты API ---------------- */
async function api(req, res, url) {
  const route = req.method + ' ' + url.pathname;
  if (req.method !== 'GET' && req.headers['x-pulse'] !== '1') bad('Запрещено', 403);
  if (route === 'POST /api/auth/request') return requestCode(req, res);
  if (route === 'POST /api/auth/verify') return verifyCode(req, res);
  const { user, key } = auth(req);
  if (route === 'GET /api/state') return json(res, 200, stateFor(user));
  if (route === 'GET /api/statuses') return json(res, 200, { statuses: activeStatuses(user.id) });
  if (route === 'GET /api/events') return openStream(req, res, user, key, url);
  if (route === 'POST /api/upload') return upload(req, res, user);
  if (route === 'POST /api/profile') return updateProfile(req, res, user, await readJson(req));
  if (route === 'POST /api/statuses') return createStatus(res, user, await readJson(req));
  if (route === 'POST /api/statuses/view') {
    const b = await readJson(req); const status = db.statuses?.[String(b.statusId)];
    if (!status || status.expiresAt <= Date.now() || (status.userId !== user.id && !contactsOf(user.id).has(status.userId))) bad('Статус не найден', 404);
    if (status.userId !== user.id && !status.views.includes(user.id)) { status.views.push(user.id); save(); emit(status.userId, 'status-view', { statusId: status.id, views: status.views.length }); }
    return json(res, 200, { ok: true, views: status.views.length });
  }
  if (route === 'POST /api/signal') return signal(req, res, user);
  if (route === 'GET /api/history') {
    const chat = myChat(user, url.searchParams.get('chatId'));
    const older = chat.messages.filter(m => m.seq < Number(url.searchParams.get('before')));
    return json(res, 200, { messages: older.slice(-100), more: older.length > 100 });
  }
  if (route === 'POST /api/logout') {
    delete db.sessions[key]; save();
    json(res, 200, { ok: true }, { 'set-cookie': cookie(req, '', 0) });
    for (const r of streams.get(user.id) || []) if (r.sessionKey === key) r.end();
    return;
  }
  if (req.method !== 'POST') bad('Не найдено', 404);
  const b = await readJson(req);
  if (url.pathname === '/api/chats/direct') {
    limit('find:' + user.id, 30, 3600e3);
    const lookup = clean(b.phone, 40).trim();
    const peer = lookup.startsWith('@')
      ? Object.values(db.users).find(u => String(u.username || '').toLowerCase() === lookup.slice(1).toLowerCase())
      : Object.values(db.users).find(u => u.phone === normalizePhone(lookup));
    if (!peer) bad('Этот номер ещё не зарегистрирован в Kivo', 404);
    if (peer.id === user.id) bad('Это ваш номер');
    let chat = directBetween(user.id, peer.id);
    if (!chat) { const cid = id(); chat = db.chats[cid] = { id: cid, type: 'direct', members: [user.id, peer.id], messages: [], read: {} }; announceChat(chat); }
    return json(res, 200, { chat: chatView(chat), users: chat.members.map(i => publicUser(db.users[i])) });
  }
  if (url.pathname === '/api/chats/group') {
    limit('group:' + user.id, 20, 3600e3);
    const title = clean(b.title, 40);
    if (title.length < 2) bad('Введите название группы');
    const known = contactsOf(user.id);
    const members = [...new Set(Array.isArray(b.members) ? b.members : [])].filter(x => known.has(x)).slice(0, 100);
    if (!members.length) bad('Выберите хотя бы одного участника');
    const cid = id();
    let avatarId = null; if (b.avatarId) { const f = fileForOwner(String(b.avatarId), user.id); if (!/^image\//.test(f.mime)) bad('Аватар группы должен быть изображением'); avatarId = f.id; }
    const chat = db.chats[cid] = { id: cid, type: 'group', title, color: COLORS[crypto.randomInt(COLORS.length)], createdBy: user.id, avatarId, members: [user.id, ...members], messages: [], read: {} };
    announceChat(chat);
    addMessage(chat, user.id, 'system', { text: `Группа «${title}» создана` });
    return json(res, 200, { chat: chatView(chat), users: chat.members.map(i => publicUser(db.users[i])) });
  }
  if (url.pathname === '/api/messages') {
    limit('msg:' + user.id, 60, 60e3);
    const chat = myChat(user, b.chatId);
    const clientId = clean(b.clientId, 40);
    const dup = clientId && chat.messages.slice(-30).find(m => m.from === user.id && m.clientId === clientId);
    if (dup) return json(res, 200, { message: dup });
    let message;
    if (b.fileId) {
      if (!has(db.files, b.fileId) || db.files[b.fileId].owner !== user.id) bad('Файл не найден', 404);
      const { id: fid, name, mime, size } = db.files[b.fileId];
      let type = 'file';
      if (INLINE.test(mime)) type = mime.split('/')[0];
      if (b.circle && type === 'video') type = 'circle';
      message = addMessage(chat, user.id, type, { file: { id: fid, name, mime, size }, clientId });
    } else {
      const text = String(b.text ?? '').trim().slice(0, 4000);
      if (!text) bad('Пустое сообщение');
      if (chat.type === 'bot') limit('ai:' + user.id, Number(env.AI_HOURLY_LIMIT || 40), 3600e3, 'Помощник отвечает ограниченное число раз в час');
      const replyTo = clean(b.replyTo, 64);
      if (replyTo && !chat.messages.some(m => m.id === replyTo && !m.deleted)) bad('Сообщение для ответа не найдено', 404);
      message = addMessage(chat, user.id, 'text', { text, clientId, ...(replyTo ? { replyTo } : {}) });
      if (chat.type === 'bot') botReply(chat);
    }
    return json(res, 200, { message });
  }
  if (url.pathname === '/api/chats/group/update') {
    const chat = myChat(user, b.chatId);
    if (chat.type !== 'group') bad('Это не группа');
    if ((chat.createdBy || chat.members[0]) !== user.id) bad('Изменять группу может только её создатель', 403);
    const title = clean(b.title ?? chat.title, 40);
    if (title.length < 2) bad('Название группы должно содержать минимум 2 символа');
    if (b.avatarId !== undefined) {
      if (!b.avatarId) chat.avatarId = null;
      else { const f = fileForOwner(String(b.avatarId), user.id); if (!/^image\//.test(f.mime)) bad('Аватар группы должен быть изображением'); chat.avatarId = f.id; }
    }
    const previousMembers = [...chat.members];
    if (Array.isArray(b.members)) {
      const existing = new Set(chat.members);
      const known = contactsOf(user.id);
      const wanted = [...new Set(b.members.map(x => String(x)))].filter(x => x === user.id || existing.has(x) || known.has(x)).slice(0, 100);
      chat.members = [...new Set([user.id, ...wanted])];
      for (const [uid, seq] of Object.entries(chat.read || {})) if (!chat.members.includes(uid)) delete chat.read[uid];
    }
    chat.title = title; save();
    for (const removed of previousMembers.filter(uid => !chat.members.includes(uid))) emit(removed, 'chat-removed', { chatId: chat.id });
    announceChat(chat);
    return json(res, 200, { chat: chatView(chat), users: chat.members.map(i => publicUser(db.users[i])) });
  }
  if (url.pathname === '/api/messages/edit') {
    const chat = myChat(user, b.chatId);
    const m = chat.messages.find(x => x.id === String(b.messageId));
    if (!m || m.from !== user.id || m.type !== 'text' || m.deleted) bad('Сообщение нельзя изменить', 404);
    if (Date.now() - m.ts > 15 * 60e3) bad('Редактирование доступно в течение 15 минут');
    const text = String(b.text ?? '').trim().slice(0, 4000); if (!text) bad('Текст не может быть пустым');
    m.text = text; m.editedAt = Date.now(); save();
    for (const uid of chat.members) emit(uid, 'message-update', { chatId: chat.id, message: m });
    return json(res, 200, { message: m });
  }
  if (url.pathname === '/api/messages/delete') {
    const chat = myChat(user, b.chatId);
    const m = chat.messages.find(x => x.id === String(b.messageId));
    if (!m || m.from !== user.id || m.type === 'system' || m.deleted) bad('Сообщение нельзя удалить', 404);
    if (Date.now() - m.ts > 24 * 60 * 60e3) bad('Удаление доступно в течение 24 часов');
    m.deleted = true; m.text = ''; delete m.file; delete m.replyTo; m.reactions = {}; m.deletedAt = Date.now(); save();
    for (const uid of chat.members) emit(uid, 'message-update', { chatId: chat.id, message: m });
    return json(res, 200, { message: m });
  }
  if (url.pathname === '/api/messages/react') {
    const chat = myChat(user, b.chatId);
    const m = chat.messages.find(x => x.id === String(b.messageId));
    const emoji = String(b.emoji || '');
    if (!m || m.deleted || !['👍','❤️','😂','😮','😢','🙏','🔥','👏'].includes(emoji)) bad('Реакция недоступна');
    if (!m.reactions || typeof m.reactions !== 'object') m.reactions = {};
    if (m.reactions[user.id] === emoji) delete m.reactions[user.id]; else m.reactions[user.id] = emoji;
    save(); for (const uid of chat.members) emit(uid, 'message-update', { chatId: chat.id, message: m });
    return json(res, 200, { reactions: m.reactions });
  }
  if (url.pathname === '/api/read') {
    const chat = myChat(user, b.chatId);
    const last = chat.messages.at(-1)?.seq || 0;
    if ((chat.read[user.id] || 0) < last) {
      chat.read[user.id] = last; save();
      for (const uid of chat.members) emit(uid, 'read', { chatId: chat.id, userId: user.id, seq: last });
    }
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/typing') {
    const chat = myChat(user, b.chatId);
    for (const uid of chat.members) if (uid !== user.id) emit(uid, 'typing', { chatId: chat.id, userId: user.id });
    return json(res, 200, { ok: true });
  }
  bad('Не найдено', 404);
}

/* ---------------- Статические файлы ---------------- */
const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
  '/icon.png': ['icon.png', 'image/png'], '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'] };

const server = http.createServer(async (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname.startsWith('/files/') && req.method === 'GET') return download(req, res, auth(req).user, url.pathname.slice(7), url.searchParams.has('dl'));
    if (has(STATIC, url.pathname) && (req.method === 'GET' || req.method === 'HEAD')) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-cache',
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'" });
      return res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(path.join(PUBLIC, file)));
    }
    bad('Не найдено', 404);
  } catch (e) {
    if (!e.status) console.error(e);
    if (res.headersSent) return res.destroy();
    req.resume();
    json(res, e.status || 500, { error: e.status ? e.message : 'Ошибка сервера' });
  }
});
server.requestTimeout = 10 * 60e3;

(async () => {
  try { await loadCloudDb(); } catch (e) { console.error('[Upstash]', e.message); process.exit(1); }
  server.listen(PORT, () => {
    console.log(`Kivo запущен: http://localhost:${PORT}`);
    console.log('Почта: ' + (SMTP_READY ? 'настроена' : DEV_SHOW_CODE ? 'тестовый режим, коды печатаются здесь' : 'НЕ настроена'));
    console.log('Облачная база Upstash: ' + (UPSTASH_READY ? 'подключена' : 'НЕ настроена (локальный диск)'));
    console.log('ИИ-помощник: ' + (env.AI_API_KEY ? 'API подключён' : 'без ключа, отвечает по справке'));
  });
})();
