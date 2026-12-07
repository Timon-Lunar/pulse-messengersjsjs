'use strict';
const $ = s => document.querySelector(s);
const show = (sel, on = true) => $(sel).classList.toggle('hidden', !on);
const CLIENT = Math.random().toString(36).slice(2, 12);
const rand = (n = 16) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');

let me = null, users = {}, chats = {}, ice = [], maxFileMb = 50, activeId = null, events = null, retryTimer = null;

/* ---------------- Вспомогательное ---------------- */
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const initials = n => String(n).split(' ').map(w => [...w][0]).filter(Boolean).slice(0, 2).join('').toUpperCase();
const time = ts => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const mmss = ms => { const s = Math.floor(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
const size = b => b < 1048576 ? Math.max(1, Math.round(b / 1024)) + ' КБ' : (b / 1048576).toFixed(1) + ' МБ';
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 3500); }

async function api(path, body, extra = {}) {
  let res;
  try {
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
  document.querySelectorAll('.modal,#viewer').forEach(m => m.classList.add('hidden'));
  $('#messages').innerHTML = ''; $('#chatList').innerHTML = ''; $('#msgInput').value = '';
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
    await refresh(); connect(); toast('✅ Вы вошли в Pulse');
  });
};
$('#backToStep1').onclick = () => { show('#authStep2', false); show('#authStep1'); };

/* ---------------- Загрузка данных и события ---------------- */
async function refresh() {
  const s = await api('/api/state');
  me = s.me; ice = s.ice; maxFileMb = s.maxFileMb;
  s.users.forEach(u => users[u.id] = u);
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
  paintAvatar('#meAvatar', me.name, me.color);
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
  on('chat', ({ chat, users: list }) => { list.forEach(u => users[u.id] = u); chats[chat.id] ||= chat; renderChatList(); });
  on('read', ({ chatId, userId, seq }) => {
    const c = chats[chatId]; if (!c) return;
    c.read[userId] = seq; renderChatList(); if (chatId === activeId) renderMessages();
  });
  on('presence', ({ userId, online }) => { if (users[userId]) users[userId].online = online; if (activeId) renderHeader(); });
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
const peerOf = c => users[c.members.find(x => x !== me.id)] || { name: 'Участник', color: '#00a884' };
function info(c) {
  if (c.type === 'bot') return { name: 'Помощник Pulse', color: '#7c4dff', icon: '🤖', status: 'ИИ-помощник по приложению' };
  if (c.type === 'group') return { name: c.title, color: c.color, status: 'участников: ' + c.members.length };
  const p = peerOf(c);
  return { name: p.name, color: p.color, status: (p.online ? 'в сети' : 'не в сети') + ' · ' + (p.phone || '') };
}
function paintAvatar(sel, name, color, icon) { $(sel).textContent = icon || initials(name); $(sel).style.background = color; }
const unread = c => c.messages.filter(m => m.from !== me.id && m.seq > (c.read[me.id] || 0)).length;
const LABEL = { image: '🖼️ Фото', video: '🎬 Видео', audio: '🎵 Аудио', circle: '⭕ Кружок' };
function preview(c) {
  const m = c.messages.at(-1);
  if (!m) return 'Нет сообщений';
  const who = c.type === 'group' && m.from !== me.id && m.type !== 'system' ? (users[m.from]?.name || '').split(' ')[0] + ': ' : '';
  return who + (m.text || LABEL[m.type] || '📄 ' + m.file.name);
}
function renderChatList() {
  const el = $('#chatList'); el.innerHTML = '';
  const last = c => c.messages.at(-1)?.seq || Infinity;
  Object.values(chats).sort((a, b) => (b.type === 'bot') - (a.type === 'bot') || last(b) - last(a)).forEach(c => {
    const i = info(c), m = c.messages.at(-1), n = unread(c);
    const d = document.createElement('div');
    d.className = 'chat-item' + (activeId === c.id ? ' active' : '');
    d.dataset.type = c.type;
    d.innerHTML = `<div class="avatar md" style="background:${esc(i.color)}">${esc(i.icon || initials(i.name))}</div>
      <div class="ci-body"><div class="ci-top"><span class="ci-name">${esc(i.name)}</span><span class="ci-time">${m ? time(m.ts) : ''}</span></div>
      <div class="ci-top"><span class="ci-prev">${esc(preview(c).slice(0, 80))}</span>${n ? `<span class="badge">${n}</span>` : ''}</div></div>`;
    d.onclick = () => openChat(c.id);
    el.appendChild(d);
  });
}

/* ---------------- Окно чата ---------------- */
function openChat(id) {
  activeId = id;
  $('#messages').innerHTML = ''; $('#msgInput').value = '';
  show('#empty-state', false); show('#chat-view');
  $('#appScreen').classList.add('chat-open');
  renderHeader(); renderMessages(true); markRead(); renderChatList();
}
function closeChat() {
  activeId = null;
  $('#appScreen').classList.remove('chat-open');
  show('#chat-view', false); show('#empty-state'); renderChatList();
}
function renderHeader() {
  const c = chats[activeId]; if (!c) return;
  const i = info(c);
  paintAvatar('#chAvatar', i.name, i.color, i.icon);
  $('#chName').textContent = i.name; $('#chStatus').textContent = i.status;
  show('#audioCallBtn', c.type === 'direct'); show('#videoCallBtn', c.type === 'direct');
  show('#attachBtn', c.type !== 'bot'); show('#botNote', c.type === 'bot');
}
function messageNode(c, m) {
  const mine = m.from === me.id;
  const d = document.createElement('div');
  d.dataset.id = m.id;
  if (m.type === 'system') { d.className = 'msg system'; d.textContent = m.text + ' · ' + time(m.ts); return d; }
  d.className = 'msg ' + (mine ? 'mine' : 'theirs') + (m.type === 'text' ? '' : ' media');
  let html = c.type === 'group' && !mine ? `<div class="group-sender" style="color:${esc(users[m.from]?.color || '#53bdeb')}">${esc(users[m.from]?.name || 'Участник')}</div>` : '';
  const url = m.file ? '/files/' + encodeURIComponent(m.file.id) : '';
  if (m.type === 'text') html += `<span>${esc(m.text)}</span>`;
  else if (m.type === 'image') html += `<img src="${url}" alt="фото">`;
  else if (m.type === 'video') html += `<video class="clip" src="${url}" controls playsinline preload="metadata"></video><a class="file" href="${url}?dl=1" download="${esc(m.file.name)}"><small>⬇ Скачать · ${size(m.file.size)}</small></a>`;
  else if (m.type === 'audio') html += `<audio src="${url}" controls preload="metadata"></audio>`;
  else if (m.type === 'circle') html += `<div class="circle-wrap"><video src="${url}" loop autoplay muted playsinline></video></div>`;
  else html += `<a class="file" href="${url}?dl=1" download="${esc(m.file.name)}"><span class="fi">📄</span><div><b>${esc(m.file.name)}</b><small>${size(m.file.size)} · скачать</small></div></a>`;
  html += `<div class="meta"><span>${time(m.ts)}</span>${mine ? '<span class="ticks"></span>' : ''}</div>`;
  d.innerHTML = html;
  const img = d.querySelector('img');
  if (img) {
    img.onclick = () => { $('#viewerImg').src = url; $('#viewerLink').href = url + '?dl=1'; $('#viewerLink').download = m.file.name; show('#viewer'); };
    img.onload = () => { const box = $('#messages'); if (box.scrollHeight - box.scrollTop - box.clientHeight < 420) box.scrollTop = box.scrollHeight; };
  }
  if (m.type === 'circle') { const v = d.querySelector('video'); v.onclick = () => { if (v.muted) { v.muted = false; v.currentTime = 0; v.play(); } else v.paused ? v.play() : v.pause(); }; }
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
    const r = await api('/api/messages', { chatId, text, clientId });
    if (activeId === chatId && input.value.trim() === text) input.value = '';
    addMessage(chatId, r.message); retryId = null;
  } catch (e) { retryId = { key: chatId + text, id: clientId }; toast(e.message); }
  finally { sending = false; }
}
$('#sendBtn').onclick = sendText;
$('#msgInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) sendText(); });
$('#msgInput').addEventListener('input', () => {
  if (activeId && chats[activeId].type !== 'bot' && Date.now() - lastTyping > 2000) { lastTyping = Date.now(); api('/api/typing', { chatId: activeId }).catch(() => {}); }
});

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
$('#attachBtn').onclick = e => { e.stopPropagation(); $('#attachMenu').classList.toggle('hidden'); };
document.addEventListener('click', () => show('#attachMenu', false));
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

/* ---------------- Новый чат и группы ---------------- */
function adopt(r) { r.users.forEach(u => users[u.id] = u); chats[r.chat.id] ||= r.chat; renderChatList(); openChat(r.chat.id); }
$('#newChatBtn').onclick = () => { $('#findPhone').value = ''; $('#findErr').textContent = ''; show('#contactsModal'); $('#findPhone').focus(); };
$('#findCancel').onclick = () => show('#contactsModal', false);
$('#newChatForm').onsubmit = async e => {
  e.preventDefault(); $('#findErr').textContent = '';
  try { adopt(await api('/api/chats/direct', { phone: $('#findPhone').value })); show('#contactsModal', false); }
  catch (err) { $('#findErr').textContent = err.message; }
};
$('#newGroupBtn').onclick = () => {
  const ids = [...new Set(Object.values(chats).filter(c => c.type === 'direct').map(c => peerOf(c).id))];
  const box = $('#groupContacts'); box.innerHTML = ids.length ? '' : '<p style="font-size:13px;color:#8696a0;padding:8px 0">Сначала начните личный чат с кем-нибудь (✎).</p>';
  ids.forEach(id => {
    const u = users[id], row = document.createElement('label');
    row.className = 'contact-row';
    row.innerHTML = `<input type="checkbox" value="${esc(id)}"><div class="avatar sm" style="background:${esc(u.color)}">${esc(initials(u.name))}</div><span>${esc(u.name)}</span>`;
    box.appendChild(row);
  });
  $('#groupName').value = ''; show('#groupModal');
};
$('#groupCancel').onclick = () => show('#groupModal', false);
$('#groupCreate').onclick = async () => {
  const members = [...$('#groupContacts').querySelectorAll('input:checked')].map(i => i.value);
  $('#groupCreate').disabled = true;
  try { adopt(await api('/api/chats/group', { title: $('#groupName').value, members })); show('#groupModal', false); }
  catch (e) { toast(e.message); }
  finally { $('#groupCreate').disabled = false; }
};
$('#groupModal').onclick = $('#contactsModal').onclick = e => { if (e.target === e.currentTarget) show('#' + e.target.id, false); };
$('#circleModal').onclick = e => { if (e.target === e.currentTarget) closeCircle(); };

/* ---------------- Прочее ---------------- */
$('#backBtn').onclick = closeChat;
$('#logoutBtn').onclick = async () => {
  if (!confirm('Выйти из аккаунта?')) return;
  endCall();
  try { await api('/api/logout', {}); showAuth(); } catch (e) { toast(e.message); }
};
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

/* ---------------- Старт ---------------- */
(function start() {
  refresh().then(connect).catch(e => {
    if (e.status === 401) showAuth(); else { toast(e.message); setTimeout(start, 3000); }
  });
})();
