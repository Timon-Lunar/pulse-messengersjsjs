// Минимальный SMTP-клиент (TLS, порт 465) для отправки кода через Gmail.
const tls = require('node:tls');

const b64 = s => Buffer.from(s, 'utf8').toString('base64');

function sendMail({ host, port, user, pass, to, subject, text }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host });
    let buffer = '', waiter = null, done = false;
    const fail = err => { if (done) return; done = true; socket.destroy(); reject(err); };
    socket.setTimeout(20000, () => fail(new Error('SMTP: превышено время ожидания')));
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('SMTP: соединение закрыто')));
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      // Последняя строка ответа имеет вид "250 text" (пробел после кода)
      const m = buffer.match(/(?:^|\n)(\d{3}) [^\n]*\r?\n$/);
      if (m && waiter) { const w = waiter; waiter = null; const full = buffer; buffer = ''; w(Number(m[1]), full); }
    });
    const step = (command, expected) => new Promise((res, rej) => {
      waiter = (code, full) => code === expected ? res() : rej(new Error('SMTP ' + code + ': ' + full.trim().slice(0, 200)));
      if (command !== null) socket.write(command + '\r\n');
    });
    const body = b64(text).replace(/.{76}/g, '$&\r\n');
    const data = [
      `From: =?UTF-8?B?${b64('Pulse')}?= <${user}>`,
      `To: <${to}>`,
      `Subject: =?UTF-8?B?${b64(subject)}?=`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '', body, '.'
    ].join('\r\n');
    (async () => {
      await step(null, 220);
      await step('EHLO pulse.local', 250);
      await step('AUTH PLAIN ' + b64(`\0${user}\0${pass}`), 235);
      await step(`MAIL FROM:<${user}>`, 250);
      await step(`RCPT TO:<${to}>`, 250);
      await step('DATA', 354);
      await step(data, 250);
      done = true;
      socket.end('QUIT\r\n');
      resolve();
    })().catch(fail);
  });
}

module.exports = { sendMail };
