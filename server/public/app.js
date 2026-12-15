'use strict';
const $ = s => document.querySelector(s);
const show = (sel, on = true) => $(sel).classList.toggle('hidden', !on);
const CLIENT = Math.random().toString(36).slice(2, 12);
const rand = (n = 16) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');

let me = null, users = {}, chats = {}, statuses = [], ice = [], maxFileMb = 50, activeId = null, events = null, retryTimer = null, pendingStatusFile = null, replyTarget = null, groupEditId = null, voiceRecorder = null, voiceChunks = [], voiceStream = null, voiceChatId = null, voiceCancel = false;
let chatFilter = 'all', chatQuery = '';

/* ---------------- Вспомогательное ---------------- */
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const initials = n => String(n).split(' ').map(w => [...w][0]).filter(Boolean).slice(0, 2).join('').toUpperCase();
const time = ts => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const mmss = ms => { const s = Math.floor(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
const size = b => b < 1048576 ? Math.max(1, Math.round(b / 1024)) + ' КБ' : (b / 1048576).toFixed(1) + ' МБ';
const ago = ts => { const m = Math.max(0, Math.round((Date.now() - ts) / 60000)); return m < 1 ? 'только что' : m < 60 ? m + ' мин назад' : Math.floor(m / 60) + ' ч назад'; };
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 3500); }

// значки голосовой кнопки и поле ввода: кнопка «микрофон» меняется на «отправить», когда есть текст
const ICON_MIC = '<svg class="ic"><use href="#i-mic"/></svg>', ICON_STOP = '<svg class="ic"><use href="#i-stop"/></svg>';
function syncComposer() {
  const hasText = $('#msgInput').value.trim().length > 0;
  const rec = voiceRecorder?.state === 'recording';
  show('#sendBtn', hasText && !rec);
  show('#voiceBtn', !hasText || rec);
}
function setVoiceIcon(rec) {
  const b = $('#voiceBtn');
  b.innerHTML = rec ? ICON_STOP : ICON_MIC;
  b.classList.toggle('recording', rec);
  syncComposer();
}

async function api(path, body, extra = {}) {
  let res;
  try {
    // заголовок x-pulse — часть протокола сервера, его имя менять нельзя
    res = await fetch(path, body === undefined ? extra : { method: 'POST', headers: { 'content-type': 'application/json', 'x-pulse': '1' }, body: JSON.stringify(body), ...extra });
  } catch { throw new Error('Нет связи с сервером'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && me) showAuth();
    const e = new Error(data.error || 'Ошибка ' + res.status); e.status = res.status; throw e;
  }
  return data;
}

/* ---------------- Регистрация и вход ---------------- */
let requestId = null;
function showAuth() {
  me = null; activeId = null; chats = {}; users = {};
  if (events) { events.close(); events = null; }
  clearTimeout(retryTimer);
  cleanupCall(); closeCircle();
  if (voiceRecorder?.state === 'recording') { voiceCancel = true; $('#voiceBtn').disabled = true; voiceRecorder.stop(); voiceStream?.getTracks().forEach(t => t.stop()); voiceStream = null; }
  replyTarget = null; show('#replyBar', false);
  document.querySelectorAll('.modal,#viewer').forEach(m => m.classList.add('hidden'));
  $('#messages').innerHTML = ''; $('#chatList').innerHTML = ''; $('#msgInput').value = ''; setVoiceIcon(false);
  chatFilter = 'all'; chatQuery = ''; $('#chatSearch').value = ''; show('#searchBar', false);
  $('#chatFilters').querySelectorAll('.pill').forEach(p => p.classList.toggle('active', p.dataset.filter === 'all'));
  show('#plusMenu', false); show('#emojiPanel', false); switchTab('chats');
  $('#appScreen').classList.remove('chat-open');
  show('#appScreen', false); show('#chat-view', false); show('#empty-state'); show('#authScreen');
  show('#authStep1'); show('#authStep2', false);
}
async function busy(button, errSel, fn) {
  $(errSel).textContent = ''; $(button).disabled = true;
  try { await fn(); } catch (e) { $(errSel).textContent = e.message; } finally { $(button).disabled = false; }
}
$('#authStep1').onsubmit = e => {
  e.preventDefault();
  busy('#sendCodeBtn', '#authErr', async () => {
    const r = await api('/api/auth/request', { name: $('#regName').value, phone: $('#regPhone').value, email: $('#regEmail').value });
    requestId = r.requestId;
    $('#sentTo').textContent = r.dev ? 'Тестовый режим: код напечатан в консоли сервера' : '📧 Код отправлен на ' + r.sentTo + '. Проверьте также «Спам».';
    $('#regCode').value = ''; $('#authErr2').textContent = '';
    show('#authStep1', false); show('#authStep2'); $('#regCode').focus();
  });
};
$('#authStep2').onsubmit = e => {
  e.preventDefault();
  busy('#verifyBtn', '#authErr2', async () => {
    await api('/api/auth/verify', { requestId, code: $('#regCode').value });
    await refresh(); connect(); toast('✅ Добро пожаловать в KIVO');
  });
};
$('#backToStep1').onclick = () => { show('#authStep2', false); show('#authStep1'); };

/* ---------------- Загрузка данных и события ---------------- */
async function refresh() {
  const s = await api('/api/state');
  me = s.me; ice = s.ice; maxFileMb = s.maxFileMb; statuses = s.statuses || [];
  renderProfile();
  s.users.forEach(u => users[u.id] = u);
  renderStatuses();
  for (const c of s.chats) {
    const old = chats[c.id];
    if (old && old.messages.length) {
      // сохраняем уже подгруженную историю
      const first = c.messages[0]?.seq || Infinity;
      const earlier = old.messages.filter(m => m.seq < first);
      if (earlier.length) { c.messages = earlier.concat(c.messages); c.more = old.more; }
    }
    chats[c.id] = c;
  }
  show('#authScreen', false); show('#appScreen');
  $('#meName').textContent = me.name; $('#mePhone').textContent = me.phone;
  paintUserAvatar('#meAvatar', me);
  renderChatList();
  if (activeId && chats[activeId]) { renderHeader(); renderMessages(); markRead(); }
}
function connect() {
  if (events) events.close();
  clearTimeout(retryTimer);
  events = new EventSource('/api/events?client=' + CLIENT);
  const on = (name, fn) => events.addEventListener(name, e => me && fn(JSON.parse(e.data)));
  on('ready', () => refresh().catch(() => {}));
  on('message', ({ chatId, message }) => addMessage(chatId, message));
  on('chat', ({ chat, users: list }) => { list.forEach(u => users[u.id] = u); chats[chat.id] = { ...chats[chat.id], ...chat, messages: chats[chat.id]?.messages || chat.messages }; renderChatList(); if (activeId === chat.id) renderHeader(); });
  on('chat-removed', ({ chatId }) => { delete chats[chatId]; if (activeId === chatId) closeChat(); renderChatList(); });
  on('message-update', ({ chatId, message }) => { const c = chats[chatId]; if (!c) return; const i = c.messages.findIndex(m => m.id === message.id); if (i >= 0) c.messages[i] = message; else c.messages.push(message); if (chatId === activeId) { document.querySelector(`#messages [data-id=\"${CSS.escape(message.id)}\"]`)?.remove(); renderMessages(); } renderChatList(); });
  on('read', ({ chatId, userId, seq }) => {
    const c = chats[chatId]; if (!c) return;
    c.read[userId] = seq; renderChatList(); if (chatId === activeId) renderMessages();
  });
  on('presence', ({ userId, online, lastSeen }) => { if (users[userId]) { users[userId].online = online; if (lastSeen) users[userId].lastSeen = lastSeen; } if (activeId) renderHeader(); renderChatList(); });
  on('profile', u => { users[u.id] = { ...users[u.id], ...u }; if (me?.id === u.id) { me = { ...me, ...u }; renderProfile(); } renderChatList(); renderStatuses(); });
  on('status', ({ status }) => { statuses = statuses.filter(x => x.id !== status.id).concat(status); renderStatuses(); });
  on('status-view', ({ statusId, views }) => { const st = statuses.find(x => x.id === statusId); if (st) { st.views = views; renderStatuses(); } });
  on('typing', ({ chatId, userId }) => showTyping(chatId, userId));
  on('signal', onSignal);
  events.onerror = () => {
    if (!events || events.readyState !== EventSource.CLOSED) return;
    retryTimer = setTimeout(() => me && refresh().then(connect).catch(e => { if (e.status !== 401) events.onerror(); }), 3000);
  };
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !me) return;
  refresh().then(() => { if (!events || events.readyState !== EventSource.OPEN) connect(); }).catch(() => {});
});

function addMessage(chatId, message) {
  const c = chats[chatId];
  if (!c) { refresh().catch(() => {}); return; }
  if (c.messages.some(m => m.id === message.id)) return;
  c.messages.push(message); c.messages.sort((a, b) => a.seq - b.seq);
  if (chatId === activeId) {
    if (message.from !== me.id) hideTyping();
    renderMessages(message.from === me.id); markRead();
  }
  renderChatList();
}

/* ---------------- Список чатов ---------------- */
const peerOf = c => users[c.members.find(x => x !== me.id)] || { name: 'Участник', color: '#8B5CF6' };
function info(c) {
  if (c.type === 'bot') return { name: 'Помощник KIVO', color: '#7c4dff', icon: '🤖', status: 'ИИ-помощник по приложению' };
  if (c.type === 'group') return { name: c.title, color: c.color, status: 'участников: ' + c.members.length };
  const p = peerOf(c);
  return { name: p.name, color: p.color, status: (p.online ? 'в сети' : 'не в сети') + ' · ' + (p.phone || '') };
}
function paintAvatar(sel, name, color, icon) { const el = $(sel); el.textContent = icon || initials(name); el.style.background = color; el.style.backgroundImage = ''; el.classList.remove('photo'); }
function paintUserAvatar(sel, u) { const el = $(sel); paintAvatar(sel, u.name, u.color); if (u.avatarId) { el.textContent = ''; el.style.backgroundImage = `url('/files/${encodeURIComponent(u.avatarId)}')`; el.classList.add('photo'); } }
const unread = c => c.messages.filter(m => m.from !== me.id && m.seq > (c.read[me.id] || 0)).length;
const LABEL = { image: '🖼️ Фото', video: '🎬 Видео', audio: '🎵 Аудио', circle: '⭕ Кружок' };
function preview(c) {
  const m = c.messages.at(-1);
  if (!m) return 'Нет сообщений';
  const who = c.type === 'group' && m.from !== me.id && m.type !== 'system' ? (users[m.from]?.name || '').split(' ')[0] + ': ' : '';
  return who + (m.deleted ? 'Это сообщение удалено' : (m.text || LABEL[m.type] || '📄 ' + (m.file?.name || 'Вложение')));
}
function renderChatList() {
  const el = $('#chatList'); el.innerHTML = '';
  const last = c => c.messages.at(-1)?.seq || Infinity;
  const q = chatQuery.toLowerCase();
  const items = Object.values(chats).filter(c => {
    if (chatFilter === 'direct' && c.type === 'group') return false;
    if (chatFilter === 'group' && c.type !== 'group') return false;
    if (q && !(String(info(c).name || '').toLowerCase().includes(q) || preview(c).toLowerCase().includes(q))) return false;
    return true;
  });
  if (!items.length) { el.innerHTML = `<div class="list-empty">${q ? 'Ничего не найдено' : chatFilter === 'group' ? 'Пока нет групп. Создайте первую кнопкой +' : 'Пока нет чатов. Начните новый кнопкой +'}</div>`; return; }
  items.sort((a, b) => (b.type === 'bot') - (a.type === 'bot') || last(b) - last(a)).forEach(c => {
    const i = info(c), m = c.messages.at(-1), n = unread(c);
    const d = document.createElement('div');
    d.className = 'chat-item' + (activeId === c.id ? ' active' : '');
    d.dataset.type = c.type;
    const peer = c.type === 'direct' ? peerOf(c) : null;
    const listAvatarId = c.type === 'group' ? c.avatarId : peer?.avatarId;
    const avatarStyle = listAvatarId ? `background:${esc(i.color)};background-image:url('/files/${encodeURIComponent(listAvatarId)}');background-size:cover;background-position:center;color:transparent` : `background:${esc(i.color)}`;
    d.innerHTML = `<div class="av-wrap"><div class="avatar md${listAvatarId ? ' photo' : ''}" style="${avatarStyle}">${esc(i.icon || initials(i.name))}</div>${peer?.online ? '<i class="online-dot"></i>' : ''}</div>
      <div class="ci-body"><div class="ci-top"><span class="ci-name">${esc(i.name)}</span><span class="ci-time">${m ? time(m.ts) : ''}</span></div>
      <div class="ci-top"><span class="ci-prev">${esc(preview(c).slice(0, 80))}</span>${n ? `<span class="badge">${n}</span>` : ''}</div></div>`;
    d.onclick = () => openChat(c.id);
    el.appendChild(d);
  });
}

/* ---------------- Окно чата ---------------- */
function openChat(id) {
  if (voiceRecorder?.state === 'recording' && voiceChatId !== id) { voiceCancel = true; $('#voiceBtn').disabled = true; voiceRecorder.stop(); voiceStream?.getTracks().forEach(t => t.stop()); voiceStream = null; setVoiceIcon(false); }
  replyTarget = null; show('#replyBar', false); show('#emojiPanel', false);
  activeId = id;
  $('#messages').innerHTML = ''; $('#msgInput').value = ''; syncComposer();
  show('#empty-state', false); show('#chat-view');
  $('#appScreen').classList.add('chat-open');
  renderHeader(); renderMessages(true); markRead(); renderChatList();
}
function closeChat() {
  if (voiceRecorder?.state === 'recording') { voiceCancel = true; $('#voiceBtn').disabled = true; voiceRecorder.stop(); voiceStream?.getTracks().forEach(t => t.stop()); voiceStream = null; setVoiceIcon(false); }
  replyTarget = null; show('#replyBar', false);
  activeId = null;
  $('#appScreen').classList.remove('chat-open');
  show('#chat-view', false); show('#empty-state'); renderChatList();
}
function renderHeader() {
  const c = chats[activeId]; if (!c) return;
  const i = info(c);
  paintAvatar('#chAvatar', i.name, i.color, i.icon);
  const avatarId = c.type === 'group' ? c.avatarId : (c.type === 'direct' ? peerOf(c).avatarId : null);
  if (avatarId) { $('#chAvatar').textContent = ''; $('#chAvatar').style.backgroundImage = `url('/files/${encodeURIComponent(avatarId)}')`; $('#chAvatar').classList.add('photo'); }
  $('#chName').textContent = i.name;
  const peer = c.type === 'direct' ? peerOf(c) : null;
  $('#chStatus').textContent = peer ? (peer.online ? 'в сети' : peer.lastSeen ? 'был(а) в сети ' + new Date(peer.lastSeen).toLocaleString('ru-RU', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' }) : 'не в сети') : i.status;
  show('#chDot', !!(peer && peer.online));
  show('#groupSettingsBtn', c.type === 'group');
  show('#audioCallBtn', c.type === 'direct'); show('#videoCallBtn', c.type === 'direct');
  show('#attachBtn', c.type !== 'bot'); show('#clipBtn', c.type !== 'bot'); show('#botNote', c.type === 'bot');
}
// всплывающая панель реакций (вместо prompt)
function pickReaction(anchor) {
  return new Promise(resolve => {
    document.querySelectorAll('.react-picker').forEach(x => x.remove());
    const box = document.createElement('div'); box.className = 'react-picker';
    const away = e => { if (!box.contains(e.target)) done(null); };
    const done = v => { box.remove(); document.removeEventListener('click', away, true); resolve(v); };
    ['❤️', '👍', '🔥', '😂', '😮', '😢', '🙏', '👏'].forEach(emo => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = emo; b.onclick = () => done(emo); box.appendChild(b);
    });
    document.body.appendChild(box);
    const r = anchor.getBoundingClientRect();
    box.style.top = Math.max(8, r.top - box.offsetHeight - 8) + 'px';
    box.style.left = Math.min(Math.max(8, r.left - box.offsetWidth / 2), innerWidth - box.offsetWidth - 8) + 'px';
    setTimeout(() => document.addEventListener('click', away, true), 0);
  });
}
function messageNode(c, m) {
  const mine = m.from === me.id;
  const d = document.createElement('div'); d.dataset.id = m.id;
  if (m.type === 'system') { d.className = 'msg system'; d.textContent = m.text + ' · ' + time(m.ts); return d; }
  d.className = 'msg ' + (mine ? 'mine' : 'theirs') + (m.type === 'text' ? '' : ' media');
  let html = c.type === 'group' && !mine ? `<div class="group-sender" style="color:${esc(users[m.from]?.color || '#C4B5FD')}">${esc(users[m.from]?.name || 'Участник')}</div>` : '';
  if (m.deleted) html += '<span class="deleted-message">Это сообщение удалено</span>';
  else {
    if (m.replyTo) { const original = c.messages.find(x => x.id === m.replyTo); html += `<div class="reply-quote"><b>${esc(original ? (original.from === me.id ? 'Вы' : users[original.from]?.name || 'Участник') : 'Сообщение')}</b><span>${esc(original ? (original.deleted ? 'Сообщение удалено' : original.text || (original.file?.name || 'Вложение')) : 'Недоступно')}</span></div>`; }
    const url = m.file ? '/files/' + encodeURIComponent(m.file.id) : '';
    if (m.type === 'text') html += `<span>${esc(m.text)}</span>`;
    else if (m.type === 'image') html += `<img src="${url}" alt="фото">`;
    else if (m.type === 'video') html += `<video class="clip" src="${url}" controls playsinline preload="metadata"></video><a class="file" href="${url}?dl=1" download="${esc(m.file.name)}"><small>⬇ Скачать · ${size(m.file.size)}</small></a>`;
    else if (m.type === 'audio') html += `<audio src="${url}" controls preload="metadata"></audio>`;
    else if (m.type === 'circle') html += `<div class="circle-wrap"><video src="${url}" loop autoplay muted playsinline></video></div>`;
    else html += `<a class="file" href="${url}?dl=1" download="${esc(m.file.name)}"><span class="fi"><svg class="ic"><use href="#i-file"/></svg></span><div><b>${esc(m.file.name)}</b><small>${size(m.file.size)} · скачать</small></div></a>`;
  }
  if (m.reactions && Object.keys(m.reactions).length) html += `<div class="reactions">${Object.entries(m.reactions).map(([uid, emoji]) => `<span title="${esc(users[uid]?.name || 'Участник')}">${esc(emoji)}</span>`).join('')}</div>`;
  html += `<div class="meta"><span>${time(m.ts)}${m.editedAt ? ' · изменено' : ''}</span>${mine && !m.deleted ? '<span class="ticks"></span>' : ''}</div>`;
  if (!m.deleted) html += `<div class="message-actions"><button data-action="reply" title="Ответить"><svg class="ic"><use href="#i-reply"/></svg></button><button data-action="react" title="Реакция"><svg class="ic"><use href="#i-smile"/></svg></button>${mine ? '<button data-action="more" title="Ещё"><svg class="ic"><use href="#i-more"/></svg></button>' : ''}</div>`;
  d.innerHTML = html;
  const img = d.querySelector('img'); if (img) { img.onclick = () => { $('#viewerImg').src = img.src; $('#viewerLink').href = img.src + '?dl=1'; $('#viewerLink').download = m.file.name; show('#viewer'); }; img.onload = () => { const box = $('#messages'); if (box.scrollHeight - box.scrollTop - box.clientHeight < 420) box.scrollTop = box.scrollHeight; }; }
  if (m.type === 'circle') { const v = d.querySelector('video'); v.onclick = () => { if (v.muted) { v.muted = false; v.currentTime = 0; v.play(); } else v.paused ? v.play() : v.pause(); }; }
  d.querySelectorAll('[data-action]').forEach(btn => btn.onclick = async () => {
    const action = btn.dataset.action;
    if (action === 'reply') { replyTarget = m; $('#replyPreview').textContent = (m.text || m.file?.name || 'Вложение').slice(0, 100); show('#replyBar'); $('#msgInput').focus(); }
    if (action === 'react') { const emoji = await pickReaction(btn); if (emoji) { try { await api('/api/messages/react', { chatId: c.id, messageId: m.id, emoji: emoji.trim() }); } catch (e) { toast(e.message); } } }
    if (action === 'more') { const choice = prompt('Введите edit для изменения или delete для удаления:', 'edit'); if (choice === 'edit') { const text = prompt('Новый текст сообщения:', m.text || ''); if (text !== null) try { const r = await api('/api/messages/edit', { chatId: c.id, messageId: m.id, text }); m.text = r.message.text; m.editedAt = r.message.editedAt; renderMessages(); } catch (e) { toast(e.message); } } else if (choice === 'delete' && confirm('Удалить сообщение у всех участников?')) { try { await api('/api/messages/delete', { chatId: c.id, messageId: m.id }); } catch (e) { toast(e.message); } } }
  });
  return d;
}
// Добавляем только новые сообщения, чтобы видео и аудио не перезапускались
function renderMessages(forceBottom) {
  const c = chats[activeId]; if (!c) return;
  const box = $('#messages');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  let older = $('#olderBtn');
  if (c.more && !older) {
    older = document.createElement('button'); older.id = 'olderBtn'; older.className = 'link'; older.textContent = 'Показать ранние сообщения';
    older.onclick = loadOlder; box.prepend(older);
  } else if (!c.more && older) { older.remove(); older = null; }
  const nodes = new Map([...box.querySelectorAll('[data-id]')].map(n => [n.dataset.id, n]));
  let prev = older;
  for (const m of c.messages) {
    let node = nodes.get(m.id);
    if (!node) { node = messageNode(c, m); box.insertBefore(node, prev ? prev.nextSibling : box.firstChild); }
    const t = node.querySelector('.ticks');
    if (t) {
      const read = c.members.filter(x => x !== me.id).every(x => (c.read[x] || 0) >= m.seq) || (c.type === 'bot' && (c.read.bot || 0) >= m.seq);
      t.textContent = read ? '✓✓' : '✓'; t.classList.toggle('sent', !read);
    }
    prev = node;
  }
  if (forceBottom || atBottom) box.scrollTop = box.scrollHeight;
}
async function loadOlder() {
  const c = chats[activeId];
  try {
    const r = await api(`/api/history?chatId=${c.id}&before=${c.messages[0].seq}`);
    const box = $('#messages'), from = box.scrollHeight - box.scrollTop;
    c.messages = r.messages.concat(c.messages); c.more = r.more;
    if (activeId === c.id) { renderMessages(); box.scrollTop = box.scrollHeight - from; }
  } catch (e) { toast(e.message); }
}
function markRead() {
  const c = chats[activeId];
  if (!c || document.hidden) return;
  const last = c.messages.at(-1)?.seq || 0;
  if (last <= (c.read[me.id] || 0)) return;
  c.read[me.id] = last; renderChatList();
  api('/api/read', { chatId: c.id }).catch(() => {});
}
let typingTimer = null;
function hideTyping() { $('#typingInd')?.remove(); clearTimeout(typingTimer); if (activeId) renderHeader(); }
function showTyping(chatId, userId) {
  if (chatId !== activeId) return;
  hideTyping();
  if (userId === 'bot') {
    const t = document.createElement('div'); t.className = 'typing'; t.id = 'typingInd'; t.innerHTML = '<i></i><i></i><i></i>';
    $('#messages').appendChild(t); $('#messages').scrollTop = $('#messages').scrollHeight;
    typingTimer = setTimeout(hideTyping, 50000);
  } else {
    $('#chStatus').textContent = (chats[chatId].type === 'group' ? (users[userId]?.name || '') + ' ' : '') + 'печатает…';
    typingTimer = setTimeout(hideTyping, 3000);
  }
}

/* ---------------- Отправка ---------------- */
let sending = false, lastTyping = 0, retryId = null;
async function sendText() {
  const input = $('#msgInput'), text = input.value.trim(), chatId = activeId;
  if (!text || !chatId || sending) return;
  sending = true;
  // при повторе после сбоя используем тот же идентификатор, чтобы не было дублей
  const clientId = retryId?.key === chatId + text ? retryId.id : rand(10);
  try {
    const r = await api('/api/messages', { chatId, text, clientId, ...(replyTarget ? { replyTo: replyTarget.id } : {}) });
    if (activeId === chatId && input.value.trim() === text) input.value = '';
    syncComposer();
    replyTarget = null; show('#replyBar', false);
    addMessage(chatId, r.message); retryId = null;
  } catch (e) { retryId = { key: chatId + text, id: clientId }; toast(e.message); }
  finally { sending = false; }
}
$('#sendBtn').onclick = sendText;
$('#cancelReply').onclick = () => { replyTarget = null; show('#replyBar', false); };
$('#msgInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) sendText(); });
$('#msgInput').addEventListener('input', () => {
  syncComposer();
  if (activeId && chats[activeId].type !== 'bot' && Date.now() - lastTyping > 2000) { lastTyping = Date.now(); api('/api/typing', { chatId: activeId }).catch(() => {}); }
});

$('#voiceBtn').onclick = async () => {
  if (voiceRecorder && voiceRecorder.state === 'recording') { $('#voiceBtn').disabled = true; voiceRecorder.stop(); setVoiceIcon(false); return; }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return toast('Запись голосовых не поддерживается этим устройством');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    const mime = ['audio/webm;codecs=opus','audio/mp4','audio/webm'].find(x => MediaRecorder.isTypeSupported(x));
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    voiceStream = stream; voiceRecorder = recorder; voiceChatId = activeId; voiceCancel = false;
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      stream.getTracks().forEach(t => t.stop());
      if (voiceStream === stream) voiceStream = null;
      const chatId = voiceChatId; voiceChatId = null;
      const cancelled = voiceCancel; voiceCancel = false;
      if (voiceRecorder === recorder) voiceRecorder = null;
      $('#voiceBtn').disabled = false; setVoiceIcon(false);
      if (!blob.size || cancelled) return;
      const ext = blob.type.includes('mp4') ? 'm4a' : 'webm';
      const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: blob.type });
      if (chatId) sendFile(chatId, file, file.name);
    };
    recorder.start(); setVoiceIcon(true); toast('Запись идёт. Нажмите ■ для отправки.');
  } catch (e) { voiceStream?.getTracks().forEach(t => t.stop()); voiceStream = null; voiceRecorder = null; $('#voiceBtn').disabled = false; setVoiceIcon(false); toast('Нет доступа к микрофону: ' + e.message); }
};

/* ---------------- Фото, видео и файлы ---------------- */
function uploadFile(file, name) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/upload');
    x.setRequestHeader('x-pulse', '1');
    x.setRequestHeader('content-type', 'application/octet-stream');
    x.setRequestHeader('x-file-name', encodeURIComponent(name));
    x.setRequestHeader('x-file-type', file.type || 'application/octet-stream');
    x.upload.onprogress = e => { if (e.lengthComputable) $('#progress').textContent = `⏫ ${name}: ${Math.round(e.loaded / e.total * 100)}%`; };
    x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch {} x.status === 200 ? resolve(d) : reject(new Error(d.error || 'Ошибка загрузки')); };
    x.onerror = () => reject(new Error('Не удалось загрузить файл'));
    x.send(file);
  });
}
let uploadQueue = Promise.resolve();
function sendFile(chatId, file, name = file.name, circle = false) {
  if (file.size > maxFileMb * 1048576) return toast(`${name}: больше ${maxFileMb} МБ`);
  uploadQueue = uploadQueue.then(async () => {
    show('#progress');
    try {
      const f = await uploadFile(file, name);
      const r = await api('/api/messages', { chatId, fileId: f.id, circle, clientId: rand(10) });
      addMessage(chatId, r.message);
    } catch (e) { toast(e.message); }
    finally { show('#progress', false); }
  });
}
$('#attachBtn').onclick = e => { e.stopPropagation(); show('#emojiPanel', false); $('#attachMenu').classList.toggle('hidden'); };
document.addEventListener('click', () => { show('#attachMenu', false); show('#plusMenu', false); show('#emojiPanel', false); });
$('#attachMenu').addEventListener('click', e => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  e.stopPropagation(); show('#attachMenu', false);
  if (act === 'circle') openCircle();
  else { const input = $(act === 'media' ? '#mediaInput' : '#fileInput'); input.dataset.chat = activeId; input.click(); }
});
for (const sel of ['#mediaInput', '#fileInput']) $(sel).addEventListener('change', e => {
  const chatId = e.target.dataset.chat;
  [...e.target.files].slice(0, 10).forEach(f => { if (chats[chatId]) sendFile(chatId, f); });
  e.target.value = '';
});
$('#viewerClose').onclick = () => show('#viewer', false);

/* ---------------- Эмодзи и скрепка в строке ввода ---------------- */
const EMOJIS = ['😀','😂','😊','😍','🥰','😎','🤔','😮','😢','😡','👍','👎','🙏','👏','🔥','❤️','💜','✨','🎉','💯','😴','🤝','🙌','😉'];
EMOJIS.forEach(emo => {
  const b = document.createElement('button'); b.type = 'button'; b.textContent = emo;
  b.onclick = e => {
    e.stopPropagation();
    const input = $('#msgInput');
    if (input.value.length + emo.length > input.maxLength) return;
    const s = input.selectionStart ?? input.value.length, en = input.selectionEnd ?? s;
    input.setRangeText(emo, s, en, 'end'); input.focus(); syncComposer();
  };
  $('#emojiPanel').appendChild(b);
});
$('#emojiBtn').onclick = e => { e.stopPropagation(); show('#attachMenu', false); $('#emojiPanel').classList.toggle('hidden'); };
$('#emojiPanel').addEventListener('click', e => e.stopPropagation());
$('#clipBtn').onclick = e => { e.stopPropagation(); show('#attachMenu', false); show('#emojiPanel', false); const input = $('#fileInput'); input.dataset.chat = activeId; input.click(); };

/* ---------------- Кружок (круглое видео) ---------------- */
let circle = null;
async function openCircle() {
  const c = circle = { chatId: activeId, chunks: [] };
  show('#circleModal'); show('#circleSend', false); show('#circleRecBtn');
  $('#circleRecBtn').textContent = '● Записать'; $('#circleTimer').textContent = '';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 480, height: 480, facingMode: 'user' }, audio: true });
    if (circle !== c) return stream.getTracks().forEach(t => t.stop());
    c.stream = stream; $('#circleVideo').srcObject = stream; $('#circleVideo').play();
  } catch { toast('⚠️ Нет доступа к камере или микрофону'); closeCircle(); }
}
$('#circleRecBtn').onclick = () => {
  const c = circle;
  if (!c?.stream) return;
  if (c.rec) { if (c.rec.state === 'recording') c.rec.stop(); return; }
  c.rec = new MediaRecorder(c.stream);
  c.rec.ondataavailable = e => c.chunks.push(e.data);
  c.rec.onstop = () => {
    clearInterval(c.timer);
    if (circle !== c) return;
    const type = (c.rec.mimeType || 'video/webm').split(';')[0];
    c.blob = new Blob(c.chunks, { type }); c.url = URL.createObjectURL(c.blob);
    const v = $('#circleVideo'); v.srcObject = null; v.src = c.url; v.loop = true; v.play();
    show('#circleRecBtn', false); show('#circleSend');
  };
  c.rec.start();
  const start = Date.now();
  $('#circleRecBtn').textContent = '■ Остановить';
  c.timer = setInterval(() => {
    $('#circleTimer').textContent = '● ' + mmss(Date.now() - start);
    if (Date.now() - start >= 30000 && c.rec.state === 'recording') c.rec.stop();
  }, 250);
};
function closeCircle() {
  const c = circle; circle = null;
  show('#circleModal', false);
  if (!c) return;
  clearInterval(c.timer);
  if (c.rec?.state === 'recording') c.rec.stop();
  c.stream?.getTracks().forEach(t => t.stop());
  const v = $('#circleVideo'); v.pause(); v.srcObject = null; v.removeAttribute('src'); v.load();
  if (c.url) URL.revokeObjectURL(c.url);
}
$('#circleCancel').onclick = closeCircle;
$('#circleSend').onclick = () => {
  const c = circle;
  if (!c?.blob) return;
  sendFile(c.chatId, c.blob, c.blob.type === 'video/mp4' ? 'circle.mp4' : 'circle.webm', true);
  closeCircle();
};

/* ---------------- Звонки (WebRTC) ---------------- */
let call = null;
const signal = (c, type, data, extra) => {
  // сигналы уходят строго по порядку
  c.chain = c.chain.catch(() => {}).then(() => api('/api/signal', { type, data, callId: c.id, client: CLIENT, ...extra }));
  return c.chain;
};
function ringStart() {
  navigator.vibrate?.([500, 300, 500]);
  try {
    const ctx = new AudioContext();
    const beep = () => { const o = ctx.createOscillator(), g = ctx.createGain(); g.gain.value = .12; o.frequency.value = 520; o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + .5); navigator.vibrate?.(500); };
    beep(); const t = setInterval(beep, 1600);
    return () => { clearInterval(t); ctx.close(); navigator.vibrate?.(0); };
  } catch { return () => {}; }
}
function showCall(c, status) {
  const i = info(chats[c.chatId]);
  paintAvatar('#callAvatar', i.name, i.color);
  $('#callName').textContent = i.name; $('#callStatus').textContent = status;
  $('#callOverlay').classList.remove('hidden', 'video-live');
  show('#callTimer', false); show('#localVideo', false);
  show('#acceptBtn', c.incoming); show('#muteBtn', !c.incoming);
  show('#camBtn', !c.incoming && c.video); show('#flipBtn', !c.incoming && c.video);
  $('#muteBtn').classList.remove('off'); $('#camBtn').classList.remove('off'); $('#muteBtn').textContent = '🎙️';
}
async function getMedia(c) {
  if (!navigator.mediaDevices) throw new Error('Для звонков нужен адрес сайта с https://');
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: c.video ? { facingMode: 'user' } : false }); }
  catch (e) {
    if (!c.video) throw new Error('Нет доступа к микрофону');
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); toast('⚠️ Камера недоступна — только звук'); }
    catch { throw new Error('Нет доступа к камере и микрофону'); }
  }
  if (call !== c) { stream.getTracks().forEach(t => t.stop()); throw new Error('cancelled'); }
  c.stream = stream;
  if (stream.getVideoTracks().length) { $('#localVideo').srcObject = stream; show('#localVideo'); }
}
function createPeer(c) {
  const pc = c.pc = new RTCPeerConnection({ iceServers: ice });
  c.stream.getTracks().forEach(t => pc.addTrack(t, c.stream));
  // чтобы получать видео, даже если своя камера недоступна
  if (c.video && !c.incomingOffer && !c.stream.getVideoTracks().length) pc.addTransceiver('video', { direction: 'recvonly' });
  const remote = new MediaStream();
  pc.ontrack = e => {
    remote.addTrack(e.track);
    const v = $('#remoteVideo'); v.srcObject = remote; v.play().catch(() => {});
  };
  $('#remoteVideo').onresize = () => { if ($('#remoteVideo').videoWidth) $('#callOverlay').classList.add('video-live'); };
  pc.onicecandidate = e => { if (e.candidate) c.ready ? signal(c, 'ice', e.candidate).catch(() => {}) : c.out.push(e.candidate); };
  pc.onconnectionstatechange = () => {
    if (call !== c) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(c.lost);
      $('#callStatus').textContent = c.video ? 'Видеозвонок' : 'Аудиозвонок';
      if (!c.timer) { const start = Date.now(); show('#callTimer'); c.timer = setInterval(() => $('#callTimer').textContent = mmss(Date.now() - start), 500); }
    } else if (pc.connectionState === 'disconnected') {
      $('#callStatus').textContent = 'Восстанавливаем связь…';
      c.lost = setTimeout(() => endCall('Связь потеряна'), 12000);
    } else if (pc.connectionState === 'failed') endCall('Не удалось соединиться. Возможно, нужен TURN-сервер.');
  };
  return pc;
}
function flushOut(c) { c.ready = true; c.out.splice(0).forEach(x => signal(c, 'ice', x).catch(() => {})); }
async function flushIn(c) { for (const x of c.in.splice(0)) await c.pc.addIceCandidate(x).catch(() => {}); }
const newCall = props => ({ out: [], in: [], chain: Promise.resolve(), ready: false, incoming: false, ...props });

async function startCall(video) {
  if (call || !activeId) return;
  closeCircle();
  const c = call = newCall({ id: rand(), chatId: activeId, video });
  showCall(c, 'Вызов…');
  try {
    await getMedia(c);
    const pc = createPeer(c);
    await pc.setLocalDescription(await pc.createOffer());
    if (call !== c) return;
    const sent = signal(c, 'offer', pc.localDescription, { chatId: c.chatId, video });
    c.offered = true; flushOut(c);
    await sent;
  } catch (e) { if (call === c) { cleanupCall(); toast(e.message); } }
}
async function acceptCall() {
  const c = call;
  if (!c?.incoming || c.accepting) return;
  c.accepting = true; c.stopRing?.(); c.stopRing = null; closeCircle();
  c.incoming = false; showCall(c, 'Соединение…');
  try {
    await getMedia(c);
    const pc = createPeer(c);
    await pc.setRemoteDescription(c.incomingOffer);
    await pc.setLocalDescription(await pc.createAnswer());
    if (call !== c) return;
    await signal(c, 'answer', pc.localDescription);
    flushOut(c); await flushIn(c);
  } catch (e) { if (call === c) endCall(e.message); }
}
async function onSignal(s) {
  if (s.type === 'offer') {
    if (call) return; // сервер не пропускает второй звонок занятому пользователю
    if (!chats[s.chatId]) await refresh();
    const c = call = newCall({ id: s.callId, chatId: s.chatId, video: s.video, incoming: true, incomingOffer: s.data });
    showCall(c, s.video ? 'Входящий видеозвонок' : 'Входящий аудиозвонок');
    c.stopRing = ringStart();
    return;
  }
  const c = call;
  if (!c || s.callId !== c.id) return;
  if (s.type === 'answer') { await c.pc.setRemoteDescription(s.data); $('#callStatus').textContent = 'Соединение…'; await flushIn(c); }
  else if (s.type === 'ice') { c.pc?.remoteDescription ? c.pc.addIceCandidate(s.data).catch(() => {}) : c.in.push(s.data); }
  else if (s.type === 'taken') { cleanupCall(); toast('Звонок принят на другом устройстве'); }
  else if (s.type === 'end') { cleanupCall(); toast('Звонок завершён'); }
}
function endCall(message) {
  const c = call;
  if (!c) return;
  if (c.offered || c.incomingOffer) signal(c, 'end').catch(() => {});
  cleanupCall();
  if (typeof message === 'string') toast(message);
}
function cleanupCall() {
  const c = call; call = null;
  show('#callOverlay', false);
  if (!c) return;
  c.stopRing?.(); clearInterval(c.timer); clearTimeout(c.lost);
  c.pc?.close(); c.stream?.getTracks().forEach(t => t.stop());
  $('#remoteVideo').srcObject = null; $('#localVideo').srcObject = null;
  $('#callTimer').textContent = '00:00';
}
$('#audioCallBtn').onclick = () => startCall(false);
$('#videoCallBtn').onclick = () => startCall(true);
$('#acceptBtn').onclick = acceptCall;
$('#endCallBtn').onclick = () => endCall();
$('#muteBtn').onclick = () => {
  const tracks = call?.stream?.getAudioTracks(); if (!tracks?.length) return;
  const off = tracks[0].enabled; tracks.forEach(t => t.enabled = !off);
  $('#muteBtn').classList.toggle('off', off); $('#muteBtn').textContent = off ? '🔇' : '🎙️';
};
$('#camBtn').onclick = () => {
  const tracks = call?.stream?.getVideoTracks(); if (!tracks?.length) return;
  const off = tracks[0].enabled; tracks.forEach(t => t.enabled = !off);
  $('#camBtn').classList.toggle('off', off);
};
$('#flipBtn').onclick = async () => {
  const c = call, old = c?.stream?.getVideoTracks()[0];
  if (!old || c.flipping) return;
  c.flipping = true;
  const facing = c.facing === 'environment' ? 'user' : 'environment';
  const open = f => navigator.mediaDevices.getUserMedia({ video: { facingMode: f } }).then(s => s.getVideoTracks()[0]);
  old.stop(); // многие телефоны не открывают две камеры сразу
  let track;
  try { track = await open(facing); c.facing = facing; }
  catch { toast('Не удалось переключить камеру'); track = await open(c.facing || 'user').catch(() => null); }
  if (call !== c) return track?.stop();
  if (track) {
    track.enabled = old.enabled;
    c.stream.removeTrack(old); c.stream.addTrack(track);
    await c.pc?.getSenders().find(s => s.track === old)?.replaceTrack(track);
    $('#localVideo').srcObject = c.stream;
  }
  c.flipping = false;
};
window.addEventListener('pagehide', () => {
  if (call && (call.offered || call.incomingOffer && !call.incoming))
    api('/api/signal', { type: 'end', callId: call.id, client: CLIENT }, { keepalive: true }).catch(() => {});
});

/* ---------------- Новый чат, группы, фильтры и поиск ---------------- */
function adopt(r) { r.users.forEach(u => users[u.id] = u); chats[r.chat.id] ||= r.chat; renderChatList(); openChat(r.chat.id); }
$('#plusBtn').onclick = e => { e.stopPropagation(); show('#emojiPanel', false); $('#plusMenu').classList.toggle('hidden'); };
$('#chatFilters').addEventListener('click', e => {
  const b = e.target.closest('[data-filter]'); if (!b) return;
  chatFilter = b.dataset.filter;
  $('#chatFilters').querySelectorAll('.pill').forEach(p => p.classList.toggle('active', p === b));
  renderChatList();
});
$('#searchBtn').onclick = () => {
  const on = $('#searchBar').classList.contains('hidden');
  show('#searchBar', on);
  if (on) $('#chatSearch').focus(); else { $('#chatSearch').value = ''; chatQuery = ''; renderChatList(); }
};
$('#chatSearch').addEventListener('input', e => { chatQuery = e.target.value.trim(); renderChatList(); });
$('#newChatBtn').onclick = () => { $('#findPhone').value = ''; $('#findErr').textContent = ''; show('#contactsModal'); $('#findPhone').focus(); };
$('#findCancel').onclick = () => show('#contactsModal', false);
$('#newChatForm').onsubmit = async e => {
  e.preventDefault(); $('#findErr').textContent = '';
  try { adopt(await api('/api/chats/direct', { phone: $('#findPhone').value })); show('#contactsModal', false); }
  catch (err) { $('#findErr').textContent = err.message; }
};
$('#newGroupBtn').onclick = () => {
  const ids = [...new Set(Object.values(chats).filter(c => c.type === 'direct').map(c => peerOf(c).id))];
  const box = $('#groupContacts'); box.innerHTML = ids.length ? '' : '<p style="font-size:13px;color:#9A98B8;padding:8px 0">Сначала начните личный чат с кем-нибудь (кнопка +).</p>';
  ids.forEach(id => {
    const u = users[id], row = document.createElement('label');
    row.className = 'contact-row';
    row.innerHTML = `<input type="checkbox" value="${esc(id)}"><div class="avatar sm" style="background:${esc(u.color)}">${esc(initials(u.name))}</div><span>${esc(u.name)}</span>`;
    box.appendChild(row);
  });
  $('#groupName').value = ''; $('#groupName').disabled = false; $('#groupAvatarInput').value = ''; $('#groupAvatarInput').disabled = false; $('#groupAvatarInput').parentElement.classList.remove('hidden'); $('#groupCreate').classList.remove('hidden'); groupEditId = null; $('#groupModalTitle').textContent = '👥 Новая группа'; $('#groupCreate').textContent = 'Создать'; show('#groupModal');
};
$('#groupCancel').onclick = () => show('#groupModal', false);
$('#groupCreate').onclick = async () => {
  const members = [...$('#groupContacts').querySelectorAll('input:checked')].map(i => i.value);
  $('#groupCreate').disabled = true;
  try {
    if (groupEditId) { const payload = { chatId: groupEditId, title: $('#groupName').value, members }; const avatar = $('#groupAvatarInput').files?.[0]; if (avatar) { if (!avatar.type.startsWith('image/')) throw new Error('Выберите изображение'); const f = await uploadFile(avatar, avatar.name || 'group-avatar'); payload.avatarId = f.id; } const r = await api('/api/chats/group/update', payload); r.users.forEach(u => users[u.id] = u); chats[r.chat.id] = r.chat; renderChatList(); renderHeader(); }
    else { const payload = { title: $('#groupName').value, members }; const avatar = $('#groupAvatarInput').files?.[0]; if (avatar) { if (!avatar.type.startsWith('image/')) throw new Error('Выберите изображение'); const f = await uploadFile(avatar, avatar.name || 'group-avatar'); payload.avatarId = f.id; } adopt(await api('/api/chats/group', payload)); }
    show('#groupModal', false);
  } catch (e) { toast(e.message); }
  finally { $('#groupCreate').disabled = false; }
};
$('#groupSettingsBtn').onclick = () => { const c = chats[activeId]; if (!c || c.type !== 'group') return; const canManage = (c.createdBy || c.members[0]) === me.id; groupEditId = canManage ? c.id : null; $('#groupModalTitle').textContent = canManage ? 'Настройки группы' : 'Участники группы'; $('#groupCreate').textContent = 'Сохранить'; $('#groupName').value = c.title; $('#groupName').disabled = !canManage; $('#groupAvatarInput').value = ''; $('#groupAvatarInput').disabled = !canManage; $('#groupAvatarInput').parentElement.classList.toggle('hidden', !canManage); const ids = [...new Set([...c.members.filter(x => x !== me.id), ...Object.values(chats).filter(x => x.type === 'direct').map(x => peerOf(x).id)])]; $('#groupContacts').innerHTML = ''; ids.forEach(uid => { const u = users[uid]; if (!u) return; const row = document.createElement('label'); row.className = 'contact-row'; const check = document.createElement('input'); check.type = 'checkbox'; check.value = uid; check.checked = c.members.includes(uid); check.disabled = !canManage; const name = document.createElement('span'); name.textContent = u.name; row.append(check, name); $('#groupContacts').appendChild(row); }); $('#groupCreate').classList.toggle('hidden', !canManage); show('#groupModal'); };
$('#groupModal').onclick = $('#contactsModal').onclick = e => { if (e.target === e.currentTarget) show('#' + e.target.id, false); };
$('#circleModal').onclick = e => { if (e.target === e.currentTarget) closeCircle(); };

/* ---------------- Прочее ---------------- */
$('#backBtn').onclick = closeChat;
$('#logoutBtn').onclick = async () => {
  if (!confirm('Выйти из аккаунта?')) return;
  endCall();
  try { await api('/api/logout', {}); showAuth(); } catch (e) { toast(e.message); }
};
document.querySelectorAll('[data-soon]').forEach(b => b.onclick = () => toast('Этот раздел скоро появится'));
// кнопка «Назад» в Android-приложении
window.appBack = () => {
  if (!me) return false;
  if (call) return true;
  if (!$('#viewer').classList.contains('hidden')) { show('#viewer', false); return true; }
  if (circle) { closeCircle(); return true; }
  const modal = document.querySelector('.modal:not(.hidden)');
  if (modal) { modal.classList.add('hidden'); return true; }
  if (activeId) { closeChat(); return true; }
  return false;
};

/* ---------------- Нижняя навигация, профиль и статусы ---------------- */
function switchTab(tab) {
  if (activeId) closeChat();
  $('#appScreen').dataset.tab = tab;
  show('#profileScreen', tab === 'profile');
  show('#statusesScreen', tab === 'statuses');
  $('#bottomNav').querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  if (tab === 'statuses') refreshStatuses().catch(e => toast(e.message));
}
$('#bottomNav').addEventListener('click', e => {
  const b = e.target.closest('[data-tab]'); if (b) switchTab(b.dataset.tab);
});
function renderProfile() {
  if (!me) return;
  $('#profileName').value = me.name || '';
  $('#profileUsername').value = me.username || '';
  $('#profileAbout').value = me.about || '';
  $('#profilePhone').textContent = me.phone || '—';
  $('#profileEmail').textContent = me.email || '—';
  $('#meName').textContent = me.name || '';
  $('#profileHandle').textContent = me.username ? '@' + me.username : '';
  const about = $('#profileAboutView'); about.textContent = me.about || ''; about.classList.toggle('hidden', !me.about);
  paintUserAvatar('#profileAvatar', me);
  paintUserAvatar('#statusMyAvatar', me);
  paintUserAvatar('#meAvatar', me);
}
$('#avatarInput').addEventListener('change', async e => {
  const file = e.target.files?.[0]; e.target.value = '';
  if (!file) return;
  if (!file.type.startsWith('image/')) return toast('Выберите изображение');
  if (file.size > 8 * 1024 * 1024) return toast('Аватар должен быть не больше 8 МБ');
  try {
    const f = await uploadFile(file, file.name || 'avatar');
    const r = await api('/api/profile', { name: $('#profileName').value || me.name, username: $('#profileUsername').value, about: $('#profileAbout').value, avatarId: f.id });
    me = r.me; renderProfile(); toast('Фото профиля обновлено');
  } catch (err) { toast(err.message); }
});
$('#saveProfileBtn').onclick = async () => {
  const btn = $('#saveProfileBtn'); btn.disabled = true; $('#profileErr').textContent = '';
  try {
    const r = await api('/api/profile', { name: $('#profileName').value, username: $('#profileUsername').value, about: $('#profileAbout').value });
    me = r.me; users[me.id] = { ...users[me.id], ...me }; renderProfile(); renderChatList(); toast('Профиль сохранён');
  } catch (e) { $('#profileErr').textContent = e.message; }
  finally { btn.disabled = false; }
};
async function refreshStatuses() {
  const r = await api('/api/statuses'); statuses = r.statuses || []; renderStatuses();
}
function statusAvatar(u) {
  const av = document.createElement('div'); av.className = 'avatar'; av.textContent = initials(u.name || ''); av.style.background = u.color || '#8B5CF6';
  if (u.avatarId) { av.textContent = ''; av.style.backgroundImage = `url('/files/${encodeURIComponent(u.avatarId)}')`; av.style.backgroundSize = 'cover'; av.style.backgroundPosition = 'center'; av.classList.add('photo'); }
  return av;
}
function renderStatuses() {
  const list = $('#statusList'); if (!list) return;
  const ribbon = $('#statusRibbon');
  list.innerHTML = ''; ribbon.innerHTML = '';
  const userOf = uid => uid === me?.id ? me : users[uid] || { name: 'Пользователь', color: '#8B5CF6' };
  const grouped = new Map();
  statuses.forEach(st => { if (!grouped.has(st.userId)) grouped.set(st.userId, []); grouped.get(st.userId).push(st); });
  // горизонтальная лента кружков контактов с неоновой обводкой
  let others = 0;
  for (const [uid, items] of grouped) {
    if (uid === me?.id) continue;
    others++;
    items.sort((a, b) => a.createdAt - b.createdAt);
    const u = userOf(uid);
    const target = items.find(x => !x.viewed) || items[0];
    const item = document.createElement('div'); item.className = 'ribbon-item';
    const ring = document.createElement('div'); ring.className = 'status-ring' + (items.every(x => x.viewed) ? ' seen' : '');
    ring.appendChild(statusAvatar(u));
    const nm = document.createElement('b'); nm.textContent = (u.name || 'Пользователь').split(' ')[0];
    const tm = document.createElement('span'); tm.textContent = ago(items.at(-1).createdAt);
    item.append(ring, nm, tm); item.onclick = () => openStatus(target); ribbon.appendChild(item);
  }
  show('#statusRibbonTitle', others > 0); show('#statusRibbon', others > 0);
  // стеклянные карточки публикаций
  [...statuses].sort((a, b) => b.createdAt - a.createdAt).forEach(st => {
    const u = userOf(st.userId), mine = st.userId === me?.id, isVideo = !!st.file?.mime?.startsWith('video/');
    const url = '/files/' + encodeURIComponent(st.file.id);
    const card = document.createElement('div'); card.className = 'status-card glass-card';
    const media = document.createElement(isVideo ? 'video' : 'img'); media.className = 'status-card-media';
    if (isVideo) { media.src = url + '#t=0.1'; media.muted = true; media.playsInline = true; media.preload = 'metadata'; }
    else { media.src = url; media.alt = 'статус'; }
    const head = document.createElement('div'); head.className = 'status-card-head';
    const meta = document.createElement('div'); meta.innerHTML = `<b>${esc(mine ? 'Мой статус' : u.name || 'Пользователь')}</b><span>${esc(ago(st.createdAt))}${isVideo ? ' · видео' : ''}</span>`;
    const av = statusAvatar(u); av.classList.add('sm'); head.append(av, meta);
    card.append(media, head);
    if (st.caption || mine) {
      const foot = document.createElement('div'); foot.className = 'status-card-foot';
      foot.innerHTML = (st.caption ? `<p>${esc(st.caption)}</p>` : '') + (mine ? `<span class="views"><svg class="ic"><use href="#i-eye"/></svg>${st.views || 0}</span>` : '');
      card.appendChild(foot);
    }
    card.onclick = () => openStatus(st);
    list.appendChild(card);
  });
  $('#statusEmpty').classList.toggle('hidden', statuses.length > 0);
}
$('#addStatusBtn').onclick = () => $('#statusInput').click();
$('#myStatusCompose').addEventListener('click', e => { if (!e.target.closest('#addStatusBtn')) $('#statusInput').click(); });
$('#statusInput').addEventListener('change', e => {
  const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
  if (!file.type.startsWith('image/') && !file.type.startsWith('video/')) return toast('Поддерживаются фото и видео');
  if (file.size > 16 * 1024 * 1024) return toast('Файл статуса должен быть не больше 16 МБ');
  const preparePreview = () => {
    pendingStatusFile = file;
    const preview = $('#statusPreview'); preview.innerHTML = '';
    const media = document.createElement(file.type.startsWith('video/') ? 'video' : 'img');
    media.src = URL.createObjectURL(file); if (media.tagName === 'VIDEO') { media.controls = true; media.playsInline = true; }
    preview.appendChild(media); $('#statusCaption').value = ''; show('#statusCaptionModal');
  };
  if (file.type.startsWith('video/')) {
    const probe = document.createElement('video'), probeUrl = URL.createObjectURL(file);
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => { const duration = probe.duration; URL.revokeObjectURL(probeUrl); if (!Number.isFinite(duration) || duration > 60) return toast('Видео для статуса должно длиться не более 60 секунд'); preparePreview(); };
    probe.onerror = () => { URL.revokeObjectURL(probeUrl); toast('Не удалось прочитать видео'); };
    probe.src = probeUrl;
  } else preparePreview();
});
$('#statusCancel').onclick = () => { show('#statusCaptionModal', false); pendingStatusFile = null; $('#statusPreview').innerHTML = ''; };
$('#statusPublish').onclick = async () => {
  const file = pendingStatusFile; if (!file) return;
  const btn = $('#statusPublish'); btn.disabled = true;
  try {
    const uploaded = await uploadFile(file, file.name || 'status-media');
    const r = await api('/api/statuses', { fileId: uploaded.id, caption: $('#statusCaption').value });
    statuses.push(r.status); renderStatuses(); show('#statusCaptionModal', false); switchTab('statuses'); toast('Статус опубликован на 24 часа');
  } catch (e) { toast(e.message); }
  finally { btn.disabled = false; pendingStatusFile = null; $('#statusPreview').innerHTML = ''; }
};
async function openStatus(st) {
  const u = st.userId === me.id ? me : users[st.userId] || { name: 'Пользователь' };
  $('#statusViewerOwner').textContent = `${u.name} · ${new Date(st.createdAt).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'})}`;
  const holder = $('#statusViewerMedia'); holder.innerHTML = '';
  const media = document.createElement(st.file.mime.startsWith('video/') ? 'video' : 'img');
  media.src = '/files/' + encodeURIComponent(st.file.id); if (media.tagName === 'VIDEO') { media.controls = true; media.autoplay = true; media.playsInline = true; }
  holder.appendChild(media); $('#statusViewerCaption').textContent = st.caption || '';
  $('#statusViewerViews').textContent = st.userId === me.id ? `Просмотров: ${st.views || 0}` : '';
  show('#statusViewer');
  if (st.userId !== me.id && !st.viewed) {
    try { const r = await api('/api/statuses/view', { statusId: st.id }); st.viewed = true; st.views = r.views; renderStatuses(); }
    catch (e) { /* status may expire while open */ }
  }
}
$('#statusViewerClose').onclick = () => { show('#statusViewer', false); $('#statusViewerMedia').innerHTML = ''; };
$('#statusViewer').onclick = e => { if (e.target === e.currentTarget) $('#statusViewerClose').click(); };
$('#statusCaptionModal').onclick = e => { if (e.target === e.currentTarget) $('#statusCancel').click(); };

/* ---------------- Старт ---------------- */
(function start() {
  refresh().then(connect).catch(e => {
    if (e.status === 401) showAuth(); else { toast(e.message); setTimeout(start, 3000); }
  });
})();
