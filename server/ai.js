// ИИ-помощник. Ключ API хранится только на сервере.
const GUIDE = `Ты — «Помощник Pulse», встроенный ассистент мессенджера Pulse.
Помогай разобраться в приложении. Отвечай по-русски (или на языке пользователя), коротко и по шагам, простым текстом без Markdown.
Что есть в приложении:
- Регистрация и вход: имя, номер телефона и адрес Gmail; на почту приходит код из 6 цифр, действует 10 минут. Номер закрепляется за этой почтой. Если письма нет — проверить «Спам» и запросить код снова через минуту.
- Новый чат: кнопка ✎ вверху списка, ввести номер телефона собеседника. Он должен быть уже зарегистрирован в Pulse.
- Группа: кнопка 👥, название и участники. Участников выбирают из тех, с кем уже есть личный чат.
- Отправка: кнопка 📎 — «Фото или видео», «Файл», «Кружок» (круглое видеосообщение до 30 секунд). Размер файла ограничен (по умолчанию 50 МБ). Фото открывается по нажатию, файл скачивается по нажатию.
- Звонки: в личном чате 📞 — аудио, 🎥 — видео. Во время звонка можно выключить микрофон, камеру, переключить камеру. Групповых звонков нет. Звонок доходит, только если у собеседника открыто приложение.
- Статусы: ✓ отправлено, ✓✓ прочитано.
- Выход: кнопка ⏻.
- Разрешения камеры и микрофона на Android: Настройки телефона → Приложения → Pulse → Разрешения.
Чего нет: уведомлений при закрытом приложении, удаления и редактирования сообщений, сквозного шифрования.
Не выдумывай функции. Ты не видишь переписку пользователя, кроме этого чата с тобой. Никогда не проси коды подтверждения и пароли.`;

const FAQ = [
  [/звон|видеосвяз|камер|микрофон/i, 'Откройте личный чат и нажмите 📞 (аудио) или 🎥 (видео). У собеседника должно быть открыто приложение. Если нет звука или картинки: Настройки телефона → Приложения → Pulse → Разрешения.'],
  [/групп/i, 'Нажмите 👥 вверху списка чатов, введите название и отметьте участников. Выбрать можно тех, с кем уже есть личный чат.'],
  [/фото|видео|файл|документ|кружок|отправ/i, 'Откройте чат и нажмите 📎: «Фото или видео», «Файл» или «Кружок».'],
  [/код|почт|вход|регистр/i, 'Введите имя, номер и Gmail. Код из 6 цифр придёт на почту и действует 10 минут. Проверьте папку «Спам».'],
  [/чат|контакт|написать|добав/i, 'Нажмите ✎ и введите номер телефона собеседника. Он должен быть зарегистрирован в Pulse.'],
  [/выйти|выход/i, 'Нажмите ⏻ вверху списка чатов.']
];

function offline(question) {
  const hit = FAQ.find(([re]) => re.test(question));
  return hit ? hit[1] : 'Я могу подсказать, как начать чат, создать группу, отправить фото или файл, позвонить и войти в аккаунт. О чём рассказать?';
}

async function askAI(history, env) {
  const question = history[history.length - 1].content;
  const key = env.AI_API_KEY;
  if (!key) return offline(question);
  const provider = (env.AI_PROVIDER || 'anthropic').toLowerCase();
  try {
    let url, headers, body;
    if (provider === 'anthropic') {
      url = (env.AI_BASE_URL || 'https://api.anthropic.com/v1').replace(/\/$/, '') + '/messages';
      headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
      body = { model: env.AI_MODEL || 'claude-haiku-5-5', max_tokens: 1024, system: GUIDE, messages: history };
    } else {
      // Любой API, совместимый с OpenAI (chat/completions)
      if (!env.AI_MODEL) throw new Error('Укажите AI_MODEL в .env');
      url = (env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '') + '/chat/completions';
      headers = { authorization: 'Bearer ' + key };
      body = { model: env.AI_MODEL, messages: [{ role: 'system', content: GUIDE }, ...history] };
    }
    const res = await fetch(url, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(45000)
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 300));
    const json = await res.json();
    const text = provider === 'anthropic'
      ? (json.content || []).filter(p => p.type === 'text').map(p => p.text).join('\n')
      : json.choices?.[0]?.message?.content;
    if (!text) throw new Error('пустой ответ');
    return text.trim();
  } catch (e) {
    console.error('[ИИ]', e.message);
    return 'ИИ сейчас недоступен, поэтому отвечаю по краткой справке.\n\n' + offline(question);
  }
}

module.exports = { askAI };
