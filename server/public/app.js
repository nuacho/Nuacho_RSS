'use strict';

/* Серверная версия RSS reader.
   Отличия от десктопной: источники и история прочтения живут на сервере
   (SQLite, привязаны к аккаунту), а не в localStorage. Before всего —
   вход/регистрация; после — тот же ридер, что и в десктопной версии. */

let sources = [];        // источники пользователя: [{url, name}]
let seen = {};           // url -> [ссылки постов, которые пользователь уже открывал]
let activeUrl = null;    // какой источник сейчас открыт
let currentFeedPosts = []; // посты открытого фида (для «пометить всё как прочитанное»)
let editingUrl = null;   // URL источника, который сейчас правят

const addForm = document.getElementById('add-form');
const newUrlInput = document.getElementById('new-url');
const sourceListEl = document.getElementById('source-list');
const statusEl = document.getElementById('status');
const feedInfo = document.getElementById('feed-info');
const feedTitle = document.getElementById('feed-title');
const feedDesc = document.getElementById('feed-description');
const feedLink = document.getElementById('feed-link');
const postCount = document.getElementById('post-count');
const postsEl = document.getElementById('posts');
const markAllBtn = document.getElementById('mark-all-read');

/* ---------- Вызовы API ---------- */

const SEEN_LIMIT = 500; // максимум ссылок на источник в «просмотренных»

/** Запрос к API с JSON-телом; при ошибке бросает исключение с текстом от сервера */
async function apiCall(method, path, body) {
  const resp = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({ error: 'Сервер вернул не JSON' }));
  if (!resp.ok) {
    throw Object.assign(new Error(data.error || ('Ошибка ' + resp.status)), { status: resp.status });
  }
  return data;
}

/** Единый вызов прокси (feed/article/preview) — как в десктопной версии */
async function fetchApi(kind, target) {
  const resp = await fetch('/api/' + kind + '?url=' + encodeURIComponent(target));
  const data = await resp.json().catch(() => ({ error: 'Сервер вернул не JSON' }));
  return { ok: resp.ok, status: resp.status, data };
}

/** Сохранить историю прочтения источника на сервере (тихо: прогресс не критичен) */
function syncSeen(url) {
  const links = Array.isArray(seen[url]) ? seen[url] : [];
  return apiCall('POST', '/api/seen', { url, links }).catch(() => { /* не критично */ });
}

/* ---------- Тема: светлая / тёмная ----------
   Атрибут data-theme на <html> ставит инлайн-скрипт в <head> (до отрисовки);
   здесь — переключение по кнопке и запоминание выбора. */

const THEME_KEY = 'rss-reader-theme';
const themeBtn = document.getElementById('theme-toggle');

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const dark = theme === 'dark';
  themeBtn.textContent = dark ? '☀️' : '🌙';
  themeBtn.title = dark ? 'Светлая тема' : 'Тёмная тема';
  themeBtn.setAttribute('aria-label', themeBtn.title);
}

themeBtn.addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
  applyTheme(next);
});

applyTheme(document.documentElement.getAttribute('data-theme') || 'light');

/* ---------- Экран входа/регистрации ---------- */

const authScreen = document.getElementById('auth-screen');
const appScreen = document.getElementById('app-screen');
const authForm = document.getElementById('auth-form');
const authEmail = document.getElementById('auth-email');
const authPassword = document.getElementById('auth-password');
const authPassword2 = document.getElementById('auth-password2');
const authError = document.getElementById('auth-error');
const authSubmit = document.getElementById('auth-submit');
const authNote = document.getElementById('auth-note');
const tabLogin = document.getElementById('tab-login');
const tabRegister = document.getElementById('tab-register');
const userEmailEl = document.getElementById('user-email');
const logoutBtn = document.getElementById('logout-btn');

let authMode = 'login';

function setAuthMode(mode) {
  authMode = mode;
  const login = mode === 'login';
  tabLogin.classList.toggle('active', login);
  tabRegister.classList.toggle('active', !login);
  authSubmit.textContent = login ? 'Войти' : 'Зарегистрироваться';
  authPassword.setAttribute('autocomplete', login ? 'current-password' : 'new-password');
  authPassword.placeholder = login ? 'Пароль' : 'Пароль (минимум 8 символов)';
  // Повтор пароля нужен только при регистрации
  authPassword2.hidden = login;
  if (login) authPassword2.value = '';
  authNote.hidden = login;
  authError.hidden = true;
}

tabLogin.addEventListener('click', () => setAuthMode('login'));
tabRegister.addEventListener('click', () => setAuthMode('register'));

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  authError.hidden = true;
  // При регистрации сверяем пароль с повтором — защита от опечатки
  if (authMode === 'register' && authPassword.value !== authPassword2.value) {
    authError.textContent = 'Пароли не совпадают';
    authError.hidden = false;
    authPassword2.value = '';
    authPassword2.focus();
    return;
  }
  authSubmit.disabled = true;
  try {
    const data = await apiCall('POST', authMode === 'login' ? '/api/auth/login' : '/api/auth/register', {
      email: authEmail.value.trim(),
      password: authPassword.value,
    });
    authPassword.value = '';
    authPassword2.value = '';
    await enterReader(data.email);
  } catch (err) {
    authError.textContent = err.message;
    authError.hidden = false;
  } finally {
    authSubmit.disabled = false;
  }
});

logoutBtn.addEventListener('click', async () => {
  try { await apiCall('POST', '/api/auth/logout'); } catch { /* сессия и так умрёт на сервере */ }
  showAuth();
});

function showAuth() {
  appScreen.hidden = true;
  authScreen.hidden = false;
  sources = [];
  seen = {};
  activeUrl = null;
  currentFeedPosts = [];
  editingUrl = null;
  postsEl.textContent = '';
  feedInfo.hidden = true;
  sourceListEl.textContent = '';
  statusEl.hidden = true;
  newPostsBanner.hidden = true;
  setAuthMode('login');
  authEmail.focus();
}

/* ---------- Отрисовка столбика источников ---------- */

function renderSources() {
  sourceListEl.textContent = '';
  for (const src of sources) {
    const item = document.createElement('div');
    item.className = 'source' + (src.url === activeUrl ? ' active' : '');

    // Режим правки: вместо строки — редактор названия и ссылки
    if (editingUrl === src.url) {
      item.appendChild(makeSourceEditor(src));
      sourceListEl.appendChild(item);
      continue;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'source-name';
    btn.textContent = src.name || src.url;

    // Бейдж: если появились непрочитанные посты — жирное имя и счётчик «(N)»
    const newCount = newCounts[src.url];
    if (newCount) {
      btn.classList.add('unread');
      const cnt = document.createElement('span');
      cnt.className = 'source-count';
      cnt.textContent = ' (' + newCount + ')';
      btn.appendChild(cnt);
    }

    btn.title = src.url + '\nДвойной клик — изменить название и ссылку';
    btn.addEventListener('click', () => selectSource(src.url));
    btn.addEventListener('dblclick', () => startEdit(src.url));

    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'source-rename';
    rename.textContent = '✎';
    rename.title = 'Изменить название и ссылку источника';
    rename.addEventListener('click', (e) => {
      e.stopPropagation();
      startEdit(src.url);
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'source-remove';
    del.textContent = '×';
    del.title = 'Удалить источник';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      removeSource(src.url);
    });

    item.append(btn, rename, del);
    sourceListEl.appendChild(item);
  }
}

function startEdit(url) {
  editingUrl = url;
  renderSources();
}

// Инлайн-редактор источника: название + ссылка.
// Enter в любом поле или «Сохранить» — применить, Esc / «Отмена» — отменить.
// Пустая ссылка или ссылка, уже занятая другим источником, — сохранение
// отклоняется с сообщением, редактор остаётся открытым.
function makeSourceEditor(src) {
  const wrap = document.createElement('div');
  wrap.className = 'source-editor';

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'source-rename-input';
  nameInput.value = src.name || '';
  nameInput.placeholder = 'Название';
  nameInput.maxLength = 60;

  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.className = 'source-rename-input';
  urlInput.value = src.url || '';
  urlInput.placeholder = 'https://example.com/rss.xml';
  urlInput.maxLength = 500;
  urlInput.spellcheck = false;

  const actions = document.createElement('div');
  actions.className = 'source-editor-actions';

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'source-editor-btn save';
  saveBtn.textContent = 'Сохранить';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'source-editor-btn';
  cancelBtn.textContent = 'Отмена';

  actions.append(saveBtn, cancelBtn);
  wrap.append(nameInput, urlInput, actions);

  let closed = false;

  const finish = async (save) => {
    if (closed) return;
    const oldUrl = src.url;
    const newUrl = urlInput.value.trim();

    if (save) {
      if (!newUrl) {
        showStatus('Ссылка источника не может быть пустой.', 'error');
        return; // редактор открыт — пусть исправят ссылку
      }
      const dup = sources.find((s) => s !== src && s.url === newUrl);
      if (dup) {
        showStatus('Источник с такой ссылкой уже есть: ' + (dup.name || dup.url), 'error');
        return;
      }
      // Сохраняем на сервере; ошибка (например, 409 дубликат) — редактор остаётся
      try {
        await apiCall('PATCH', '/api/sources', { oldUrl, url: newUrl, name: nameInput.value.trim() });
      } catch (err) {
        showStatus('Не удалось сохранить источник: ' + err.message, 'error');
        return;
      }
      src.url = newUrl;
      src.name = nameInput.value.trim();

      if (oldUrl !== newUrl) {
        // Ссылку исправили: история прочтения привязана на сервере к строке
        // источника и переезжает вместе с ней; локально просто перекидываем ключ
        const oldSeen = Array.isArray(seen[oldUrl]) ? seen[oldUrl] : [];
        const curSeen = Array.isArray(seen[newUrl]) ? seen[newUrl] : [];
        const merged = [...new Set([...oldSeen, ...curSeen])].slice(0, SEEN_LIMIT);
        delete seen[oldUrl];
        if (merged.length) seen[newUrl] = merged;
        syncSeen(newUrl);

        const moved = newCounts[oldUrl];
        delete newCounts[oldUrl];
        if (moved) newCounts[newUrl] = (newCounts[newUrl] || 0) + moved;

        if (activeUrl === oldUrl) {
          activeUrl = newUrl;
          loadFeed(newUrl); // открытый источник сразу перечитываем по новой ссылке
        }
      }
    }

    closed = true;
    editingUrl = null;
    renderSources();
  };

  const onKey = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') finish(false);
  };
  nameInput.addEventListener('keydown', onKey);
  urlInput.addEventListener('keydown', onKey);
  saveBtn.addEventListener('click', () => finish(true));
  cancelBtn.addEventListener('click', () => finish(false));

  // Фокус — на название, после вставки в DOM
  requestAnimationFrame(() => { nameInput.focus(); nameInput.select(); });
  return wrap;
}

function selectSource(url) {
  activeUrl = url;
  renderSources();
  loadFeed(url);
}

async function removeSource(url) {
  try {
    await apiCall('DELETE', '/api/sources?url=' + encodeURIComponent(url));
  } catch (err) {
    showStatus('Не удалось удалить источник: ' + err.message, 'error');
    return;
  }
  sources = sources.filter((s) => s.url !== url);
  if (editingUrl === url) editingUrl = null; // удаляемый источник не должен оставаться в режиме правки
  delete newCounts[url];
  delete seen[url];
  if (activeUrl === url) {
    activeUrl = null;
    feedInfo.hidden = true;
    postsEl.textContent = '';
    newPostsBanner.hidden = true;
    showStatus('Источник удалён. Выберите другой слева.', 'info');
  }
  renderSources();
}

addForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = newUrlInput.value.trim();
  if (!url) return;
  newUrlInput.value = '';

  const existing = sources.find((s) => s.url === url);
  if (existing) {
    selectSource(url); // уже добавлен — просто открываем
    return;
  }
  try {
    await apiCall('POST', '/api/sources', { url, name: '' });
    sources.push({ url, name: '' });
    selectSource(url);
  } catch (err) {
    showStatus('Не удалось добавить источник: ' + err.message, 'error');
  }
});

/* ---------- Экспорт / импорт подписок ----------
   Формат файла: { app: 'rss-reader', version: 1, exportedAt: …, sources: [{url, name}] }.
   Тем же файлом можно перенести подписки из десктопной версии и обратно. */

const exportBtn = document.getElementById('export-subs');
const importBtn = document.getElementById('import-subs');
const importFileInput = document.getElementById('import-file');

exportBtn.addEventListener('click', () => {
  const payload = {
    app: 'rss-reader',
    version: 1,
    exportedAt: new Date().toISOString(),
    sources: sources.map((s) => ({ url: s.url, name: s.name || '' })),
  };
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'rss-subscriptions.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  showStatus('Подписки (' + sources.length + ') экспортированы в файл', 'info');
});

importBtn.addEventListener('click', () => importFileInput.click());

importFileInput.addEventListener('change', async () => {
  const file = importFileInput.files && importFileInput.files[0];
  importFileInput.value = ''; // чтобы одно и то же можно было выбрать повторно
  if (!file) return;

  let added = 0;
  let skipped = 0;
  let failed = 0;
  try {
    const data = JSON.parse(await file.text());
    const arr = Array.isArray(data) ? data : (data && Array.isArray(data.sources) ? data.sources : null);
    if (!arr) throw new Error('это не файл подписок');

    const known = new Set(sources.map((s) => s.url));
    for (const s of arr) {
      if (!s || typeof s.url !== 'string' || !s.url.trim()) { skipped++; continue; }
      const url = s.url.trim();
      if (known.has(url)) { skipped++; continue; } // дубликат — пропускаем
      const name = typeof s.name === 'string' ? s.name : '';
      try {
        await apiCall('POST', '/api/sources', { url, name });
        sources.push({ url, name });
        known.add(url);
        added++;
      } catch {
        failed++; // не удалось (например, дубликат на сервере) — пропускаем
      }
    }

    if (added) {
      renderSources();
      showStatus('Импортировано источников: ' + added +
        (skipped ? ' · пропущено (дубликаты/ошибки): ' + skipped : '') +
        (failed ? ' · не добавлено: ' + failed : ''), 'info');
    } else {
      showStatus('Новых источников нет — всё уже добавлено', 'info');
    }
  } catch (err) {
    showStatus('Не удалось импортировать: ' + err.message, 'error');
  }
});

/* ---------- Служебное ---------- */

function showStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = 'status ' + kind;
  statusEl.hidden = false;
}

function hideStatus() {
  statusEl.hidden = true;
}

function formatDate(ts) {
  return new Date(ts).toLocaleString('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

// Очистка HTML потока от опасного контента: выкидываем script/iframe и обработчики.
function sanitizeHtml(html) {
  return html
    .replace(/<(script|iframe|object|embed|form|link|meta|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(script|iframe|object|embed|form|link|meta|style)[^>]*\/?>/gi, '')
    .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi, '$1="#"');
}

/* ---------- Продолжение полного текста без повтора анонса ---------- */

// Убирает из полного текста начало, уже показанное в анонсе (.excerpt), — чтобы
// под кнопкой «Читать полностью» шло продолжение, а не дубль. Слова анонса
// сверяются с началом текста по словам (пробелы нормализуются), вырез делается
// в DOM, поэтому продолжение сохраняет разметку. Совпадения нет — вернётся
// исходный html; анонс поглотил весь текст — вернётся ''.
function contentWithoutShownPrefix(html, shownText) {
  if (!html || !shownText) return html;
  const shown = String(shownText).replace(/(?:…|\.\.\.)\s*$/, '').replace(/\s+/g, ' ').trim();
  if (!shown) return html;
  const shownWords = shown.split(' ');

  const tpl = document.createElement('template');
  tpl.innerHTML = html;

  // Текстовые узлы в порядке документа (script/style пропускаем — их текст
  // вырезает и stripHtml, из которого сложён анонс)
  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT, {
    acceptNode(t) {
      for (let p = t.parentNode; p && p !== tpl.content; p = p.parentNode) {
        if (p.nodeName === 'SCRIPT' || p.nodeName === 'STYLE') return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes = [];
  let node;
  while ((node = walker.nextNode())) textNodes.push(node);
  if (!textNodes.length) return html;

  // Сколько слов анонса подряд совпало с началом текста;
  // cutNode/cutOffset — где начинается продолжение
  let wi = 0;
  let cutNode = null;
  let cutOffset = 0;
  let done = false;
  for (const tnode of textNodes) {
    if (done) break;
    const text = tnode.textContent;
    let i = 0;
    while (i < text.length) {
      if (/\s/.test(text[i])) { i++; continue; }
      let j = i;
      while (j < text.length && !/\s/.test(text[j])) j++;
      if (text.slice(i, j) === shownWords[wi]) {
        wi++;
        cutNode = tnode;
        cutOffset = j;
        i = j;
        if (wi === shownWords.length) { done = true; break; }
      } else {
        done = true; // расхождение — режем после последнего совпавшего слова
        break;
      }
    }
  }

  if (!cutNode) return html; // анонс не совпал с началом — оставляем как есть

  // Убираем показанную часть и подрезаем граничный узел
  for (const tnode of textNodes) {
    if (tnode === cutNode) break;
    tnode.textContent = '';
  }
  cutNode.textContent = cutNode.textContent.slice(cutOffset).replace(/^\s+/, '');

  // Вычищаем опустевшие после выреза элементы (чтобы продолжение не начиналось
  // с пустых промежутков); картинки и прочие «пустые» теги не трогаем
  const keepTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr', 'svg', 'canvas']);
  const els = tpl.content.querySelectorAll('*');
  for (let i = els.length - 1; i >= 0; i--) {
    const el = els[i];
    if (keepTags.has(el.tagName.toLowerCase())) continue;
    if (!el.textContent.trim() && el.children.length === 0) el.remove();
  }

  // Если не осталось ни текста, ни медиа — анонс поглотил весь текст, показывать нечего
  if (!tpl.content.textContent.trim() &&
      !tpl.content.querySelector('img,video,audio,iframe,embed,object,svg,canvas,table,input')) return '';

  return tpl.innerHTML;
}

/* ---------- Посты ---------- */

/** Превью-картинка: ссылка на статью + изображение, которое скрывается, если не загрузилось */
function makePreviewThumb(imageUrl, articleLink) {
  const thumb = document.createElement('a');
  thumb.className = 'thumb';
  if (articleLink) {
    thumb.href = articleLink;
    thumb.target = '_blank';
    thumb.rel = 'noopener noreferrer';
  }
  const img = document.createElement('img');
  img.src = imageUrl;
  img.alt = '';
  img.loading = 'lazy';
  img.referrerPolicy = 'no-referrer'; // меньше отказов из-за защиты от хотлинков
  img.addEventListener('error', () => thumb.remove()); // битая ссылка — прячем превью
  thumb.appendChild(img);
  return thumb;
}

/* ---------- Ленивая подгрузка превью (og:image) для постов без картинки в фиде ---------- */

const previewObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries, obs) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        obs.unobserve(entry.target);
        loadOgImage(entry.target);
      }
    }, { rootMargin: '400px 0px' })
  : null;

async function loadOgImage(articleEl) {
  const articleUrl = articleEl.dataset.articleUrl;
  if (!articleUrl) return;
  try {
    const res = await fetchApi('preview', articleUrl);
    if (!res.ok) return;
    const data = res.data;
    if (!data.image || !articleEl.isConnected) return;
    articleEl.insertBefore(makePreviewThumb(data.image, articleUrl), articleEl.firstChild);
  } catch { /* нет превью — оставляем пост как есть */ }
}

/* ---------- Начало статьи сразу в карточке (посты без текста в фиде, напр. Lenta.ru) ---------- */

const leadObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries, obs) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        obs.unobserve(entry.target);
        enqueueLeadLoad(entry.target);
      }
    }, { rootMargin: '600px 0px' })
  : null;

// Очередь с ограничением параллельных запросов — чтобы не заспамить источник при быстрой прокрутке
const leadQueue = { items: [], active: 0, limit: 4 };

function enqueueLeadLoad(articleEl) {
  leadQueue.items.push(articleEl);
  pumpLeadQueue();
}

function pumpLeadQueue() {
  while (leadQueue.active < leadQueue.limit && leadQueue.items.length) {
    const el = leadQueue.items.shift();
    leadQueue.active++;
    loadArticleLead(el).finally(() => {
      leadQueue.active--;
      pumpLeadQueue();
    });
  }
}

// Достаёт со страницы статьи начало (лид) и полный текст.
// Лид показываем сразу, без клика; полный текст — по кнопке «Читать полностью» прямо в карточке.
async function loadArticleLead(articleEl) {
  const articleUrl = articleEl.dataset.articleUrl;
  if (!articleUrl) return;
  const bodyEl = articleEl.querySelector('.post-body');
  if (!bodyEl) return;

  let data = null;
  try {
    const res = await fetchApi('article', articleUrl);
    if (res.ok) data = res.data;
  } catch { /* сети нет — оставим кнопку ручного загрузки */ }

  if (!articleEl.isConnected) return;

  if (!data) {
    addManualLoadButton(articleEl, bodyEl);
    return;
  }

  // Начало статьи — сразу в карточку
  if (data.excerpt && !bodyEl.querySelector('.excerpt')) {
    const p = document.createElement('p');
    p.className = 'excerpt';
    p.textContent = data.excerpt;
    bodyEl.appendChild(p);
  }

  // Полный текст — по кнопке, разворачивается в самом ридере (не на сайте источника).
  // Начало, уже показанное в лиде, вырезаем — иначе под кнопкой идёт дубль анонса
  if (data.content && !bodyEl.querySelector('.content')) {
    const excerptEl = bodyEl.querySelector('.excerpt');
    const fullContent = contentWithoutShownPrefix(data.content, excerptEl ? excerptEl.textContent : '');
    if (fullContent) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toggle';
      btn.textContent = 'Читать полностью';
      const content = document.createElement('div');
      content.className = 'content';
      content.hidden = true;
      content.innerHTML = sanitizeHtml(fullContent);
      btn.addEventListener('click', () => {
        content.hidden = !content.hidden;
        btn.textContent = content.hidden ? 'Читать полностью' : 'Свернуть';
      });
      bodyEl.appendChild(btn);
      bodyEl.appendChild(content);
    }
  }
}

// Кнопка ручной загрузки — страховка, если автозагрузка не удалась
function addManualLoadButton(articleEl, bodyEl) {
  if (bodyEl.querySelector('.toggle')) return;
  const post = { link: articleEl.dataset.articleUrl };
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'toggle';
  btn.textContent = 'Загрузить текст статьи';
  btn.addEventListener('click', () => loadArticleText(post, btn, bodyEl));
  bodyEl.appendChild(btn);
}

function renderPost(post, feedHost) {
  const article = document.createElement('article');
  article.className = 'post';

  // Непрочитанный пост — голубой фон; клик по карточке отмечает его прочитанным
  if (isPostNew(post)) article.classList.add('post-new');
  article.addEventListener('click', () => {
    const sel = window.getSelection();
    if (sel && String(sel).length > 2) return; // выделяли текст, а не кликали
    markPostRead(article, post);
  });

  const isHttpLink = Boolean(post.link && /^https?:/i.test(post.link));
  if (isHttpLink) article.dataset.articleUrl = post.link;

  // Превью-картинка из источника (если в потоке есть изображение)
  if (post.image) {
    article.appendChild(makePreviewThumb(post.image, post.link));
  } else if (isHttpLink) {
    // В фиде картинки нет — пробуем og:image со страницы статьи (лениво, при прокрутке)
    if (previewObserver) previewObserver.observe(article);
  }

  const body = document.createElement('div');
  body.className = 'post-body';

  const h3 = document.createElement('h3');
  if (post.link) {
    const a = document.createElement('a');
    a.href = post.link;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = post.title;
    h3.appendChild(a);
  } else {
    h3.textContent = post.title;
  }
  body.appendChild(h3);

  const metaParts = [];
  if (post.ts) metaParts.push(formatDate(post.ts));
  else if (post.date) metaParts.push(post.date);
  if (post.author) metaParts.push(post.author);
  if (metaParts.length) {
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = metaParts.join(' · ');
    body.appendChild(meta);
  }

  if (post.excerpt) {
    const p = document.createElement('p');
    p.className = 'excerpt';
    p.textContent = post.excerpt;
    body.appendChild(p);
  }

  if (post.content) {
    // Из полного текста вырезаем начало, уже показанное в анонсе, —
    // под кнопкой идёт продолжение, а не дубль
    const fullContent = contentWithoutShownPrefix(post.content, post.excerpt);
    if (fullContent) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toggle';
      btn.textContent = 'Показать полностью';
      body.appendChild(btn);

      const content = document.createElement('div');
      content.className = 'content';
      content.hidden = true;
      content.innerHTML = sanitizeHtml(fullContent);
      body.appendChild(content);

      // Разворачивание/сворачивание полного текста
      btn.addEventListener('click', () => {
        content.hidden = !content.hidden;
        btn.textContent = content.hidden ? 'Показать полностью' : 'Свернуть';
      });
    }
  } else if (isHttpLink) {
    // В потоке нет ни текста, ни описания — берём со страницы статьи
    let postHost = null;
    try { postHost = new URL(post.link).host.replace(/^www\./i, ''); } catch { /* кривая ссылка */ }
    if (feedHost && postHost === feedHost && leadObserver) {
      // Сайт самого источника (например, Lenta.ru): начало статьи подгрузится
      // автоматически при прокрутке, полный текст — по кнопке «Читать полностью»
      leadObserver.observe(article);
    } else {
      // Сторонний сайт (например, ссылки из Hacker News) — кнопка ручного загрузки
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toggle';
      btn.textContent = 'Загрузить текст статьи';
      btn.addEventListener('click', () => loadArticleText(post, btn, body));
      body.appendChild(btn);
    }
  }

  article.appendChild(body);
  return article;
}

// Подгрузка полного текста статьи со страницы поста (для фидов без description)
async function loadArticleText(post, btn, bodyEl) {
  btn.disabled = true;
  btn.textContent = 'Загружаю текст…';
  try {
    const res = await fetchApi('article', post.link);
    const data = res.data;
    if (!res.ok) {
      btn.textContent = 'Не удалось загрузить: ' + (data.error || ('ошибка ' + res.status));
      btn.disabled = false;
      return;
    }
    if (!data.content) {
      btn.textContent = 'Текст на странице не найден — откройте статью по заголовку';
      btn.disabled = false;
      return;
    }

    // Если подтянулся более полный анонс — заменяем/добавляем его в карточке
    if (data.excerpt) {
      let p = bodyEl.querySelector('.excerpt');
      if (!p) {
        p = document.createElement('p');
        p.className = 'excerpt';
        bodyEl.insertBefore(p, btn);
      }
      p.textContent = data.excerpt;
    }

    // На странице статьи есть картинка, а превью у поста не было — добавляем
    if (data.image) {
      const articleEl = bodyEl.parentElement;
      if (articleEl && !articleEl.querySelector('.thumb')) {
        articleEl.insertBefore(makePreviewThumb(data.image, post.link), articleEl.firstChild);
      }
    }

    btn.remove();
    // Из полного текста вырезаем начало, уже показанное в анонсе карточки
    const excerptEl = bodyEl.querySelector('.excerpt');
    const fullContent = contentWithoutShownPrefix(data.content, excerptEl ? excerptEl.textContent : '');
    if (fullContent) {
      const content = document.createElement('div');
      content.className = 'content';
      content.innerHTML = sanitizeHtml(fullContent);
      bodyEl.appendChild(content);
    }
  } catch (err) {
    btn.textContent = 'Ошибка загрузки: ' + err.message;
    btn.disabled = false;
  }
}

function renderFeed(data) {
  feedInfo.hidden = false;
  currentFeedPosts = Array.isArray(data.posts) ? data.posts : [];

  const { title, link, description } = data.feed;
  feedTitle.textContent = '';
  if (link) {
    const a = document.createElement('a');
    a.href = link;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = title;
    feedTitle.appendChild(a);
  } else {
    feedTitle.textContent = title;
  }

  feedDesc.textContent = description || '';
  feedDesc.hidden = !description;

  if (link) {
    feedLink.href = link;
    feedLink.textContent = link;
    feedLink.hidden = false;
  } else {
    feedLink.hidden = true;
  }

  const withImages = data.posts.filter((p) => p.image).length;
  postCount.textContent =
    'Постов: ' + data.posts.length +
    (withImages ? ' · с картинкой в фиде: ' + withImages : '') +
    (data.truncated ? ' · показаны первые 100' : '');

  // Хост источника: для постов того же сайта начало статьи грузим автоматически
  let feedHost = null;
  try {
    if (data.feed.link) feedHost = new URL(data.feed.link).host.replace(/^www\./i, '');
  } catch { /* у фида может не быть ссылки */ }

  if (previewObserver) previewObserver.disconnect(); // сбрасываем наблюдения за старыми постами
  if (leadObserver) leadObserver.disconnect();
  leadQueue.items.length = 0; // отменяем ожидание загрузки для прошлого потока
  postsEl.textContent = '';
  const frag = document.createDocumentFragment();
  for (const post of data.posts) frag.appendChild(renderPost(post, feedHost));
  postsEl.appendChild(frag);
  updateMarkAllBtn();
}

/* ---------- Загрузка фида ---------- */

async function loadFeed(url) {
  hideStatus();
  feedInfo.hidden = true;
  postsEl.textContent = '';
  currentFeedPosts = []; // старый фид убран, кнопка появится после загрузки нового
  newPostsBanner.hidden = true; // баннер «новых постов» прячем на время загрузки
  showStatus('Загружаю поток…', 'info');

  try {
    const res = await fetchApi('feed', url);
    const data = res.data;
    if (!res.ok) {
      showStatus(data.error || ('Ошибка ' + res.status), 'error');
      return;
    }
    hideStatus();

    // Если у источника ещё нет имени — берём название из самого фида
    const src = sources.find((s) => s.url === url);
    if (src && (!src.name || src.name === src.url) && data.feed.title) {
      src.name = data.feed.title;
      apiCall('PATCH', '/api/sources', { oldUrl: url, url, name: src.name }).catch(() => { /* не критично */ });
    }

    // Первое открытие: текущие посты — базовая линия, «новыми» не считаем.
    // Дальше пост считается прочитанным по клику: неоткрытые остаются с
    // голубым фоном в правой колонке, в столбике — жирное имя со счётчиком
    if (!Array.isArray(seen[url])) {
      seen[url] = data.posts.map((p) => p && p.link).filter(Boolean).slice(0, SEEN_LIMIT);
      await syncSeen(url);
      delete newCounts[url];
    } else {
      const n = countNew(url, data.posts);
      if (n) newCounts[url] = n;
      else delete newCounts[url];
    }
    refreshSourcesUI();
    updateNewBanner();

    renderFeed(data);
  } catch (err) {
    showStatus('Не удалось связаться с сервером: ' + err.message, 'error');
  }
}

/* ---------- Автообновление фидов: бейджи новых постов ---------- */

const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // проверяем источники каждые 5 минут

let newCounts = {};    // url -> количество новых постов (для бейджа в столбике)
let lastRefreshAt = 0;

/** Пост ещё не открывали? (голубой фон в правой колонке) */
function isPostNew(post) {
  if (!post || !post.link) return false;
  const seenLinks = seen[activeUrl];
  return Array.isArray(seenLinks) && !seenLinks.includes(post.link);
}

/** Клик по посту — прочитан: белый фон, счётчик новых в столбике уменьшается */
function markPostRead(articleEl, post) {
  if (!post || !post.link) return;
  articleEl.classList.remove('post-new');
  const prev = Array.isArray(seen[activeUrl]) ? seen[activeUrl] : [];
  if (prev.includes(post.link)) return;
  seen[activeUrl] = [post.link, ...prev].slice(0, SEEN_LIMIT);
  syncSeen(activeUrl);
  if (newCounts[activeUrl]) {
    if (newCounts[activeUrl] > 1) newCounts[activeUrl]--;
    else delete newCounts[activeUrl];
  }
  refreshSourcesUI();
  updateNewBanner();
  updateMarkAllBtn();
}

/** Кнопка «пометить всё как прочитанное» видна, только если в открытом фиде есть непрочитанные */
function updateMarkAllBtn() {
  const hasUnread = Boolean(activeUrl) && Array.isArray(seen[activeUrl])
    && currentFeedPosts.some((p) => p && p.link && !seen[activeUrl].includes(p.link));
  markAllBtn.hidden = !hasUnread;
}

/** «Пометить всё как прочитанное»: все посты открытого фида становятся прочитанными */
function markAllRead() {
  if (!activeUrl || !currentFeedPosts.length) return;
  const prev = Array.isArray(seen[activeUrl]) ? seen[activeUrl] : [];
  const links = currentFeedPosts.map((p) => p && p.link).filter(Boolean);
  seen[activeUrl] = [...new Set([...links, ...prev])].slice(0, SEEN_LIMIT);
  syncSeen(activeUrl);
  // Все карточки с голубым фоном белеют
  for (const el of postsEl.querySelectorAll('.post.post-new')) {
    el.classList.remove('post-new');
  }
  delete newCounts[activeUrl];
  refreshSourcesUI();
  updateNewBanner();
  updateMarkAllBtn();
}

markAllBtn.addEventListener('click', markAllRead);

/** Сколько постов в фиде ещё не было в поле зрения пользователя */
function countNew(url, posts) {
  const prev = new Set(Array.isArray(seen[url]) ? seen[url] : []);
  const fresh = new Set();
  for (const p of posts) {
    if (p && p.link && !prev.has(p.link)) fresh.add(p.link);
  }
  return fresh.size;
}

function pluralPosts(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'новый пост';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'новых поста';
  return 'новых постов';
}

// Баннер «N новых постов» над списком открытого фида:
// автообновление не должно дергать пользователя, когда он читает
const newPostsBanner = document.createElement('button');
newPostsBanner.type = 'button';
newPostsBanner.className = 'new-posts-banner';
newPostsBanner.hidden = true;
newPostsBanner.addEventListener('click', () => {
  if (activeUrl) loadFeed(activeUrl);
});
postsEl.parentNode.insertBefore(newPostsBanner, postsEl);

function updateNewBanner() {
  const n = newCounts[activeUrl];
  if (n) {
    newPostsBanner.textContent = '⟳ ' + n + ' ' + pluralPosts(n) + ' — нажмите, чтобы обновить';
    newPostsBanner.hidden = false;
  } else {
    newPostsBanner.hidden = true;
  }
}

// Не перерисовываем столбик, пока пользователь правит источник
function refreshSourcesUI() {
  if (!editingUrl) renderSources();
}

// Тихо проверить один источник: обновить бейдж, не трогая открытый фид
async function checkSource(src) {
  try {
    const res = await fetchApi('feed', src.url);
    if (!res.ok) return;
    const data = res.data;
    if (data.error || !Array.isArray(data.posts) || !data.posts.length) return;

    if (!Array.isArray(seen[src.url])) {
      // Источник виден впервые: текущие посты — базовая линия, «новыми» не считаем
      seen[src.url] = data.posts.map((p) => p.link).filter(Boolean).slice(0, SEEN_LIMIT);
      syncSeen(src.url);
      return;
    }

    const n = countNew(src.url, data.posts);
    if (n) newCounts[src.url] = n;
    else delete newCounts[src.url];
  } catch { /* ошибка одного источника не мешает остальным */ }
}

async function refreshAllSources() {
  if (appScreen.hidden) return; // не авторизованы — проверять нечего
  lastRefreshAt = Date.now();
  await Promise.all(sources.map(checkSource));
  refreshSourcesUI();
  updateNewBanner();
}

setInterval(refreshAllSources, REFRESH_INTERVAL_MS);

// Если вкладку долго не было видно — проверить сразу при возврате
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastRefreshAt > REFRESH_INTERVAL_MS) {
    refreshAllSources();
  }
});

/* ---------- Карандашные конвертики на экране входа ----------
   15 конвертиков возникают в случайных точках экрана: плавно
   проявляются, повисают, плавно гаснут и позже появляются в новом
   месте. Размеры, наклон, позиции и тайминги случайны. Фильтр
   «карандашной» дрожи линий (envelopePencil) описан в index.html. */

function startEnvelopeRain() {
  const layer = document.getElementById('envelopes');
  if (!layer || layer.childElementCount) return;

  const rand = (min, max) => min + Math.random() * (max - min);
  const COUNT = 15;

  // Конвертик от руки: слегка кривоватый контур, клапан, два штриха подгиба
  const makeEnvelope = () => {
    const el = document.createElement('div');
    el.className = 'envelope';
    el.style.width = Math.round(rand(38, 88)) + 'px';
    el.style.transform = `rotate(${rand(-24, 24).toFixed(1)}deg)`;
    el.innerHTML =
      '<svg viewBox="0 0 64 44" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">' +
      `<g filter="url(#envelopePencil)" stroke-width="${rand(2, 2.8).toFixed(1)}">` +
      '<path d="M4 7 C22 5.5 44 6 60 7 C61 18 61 29 60 38 C42 39.5 21 39 4 38 C3 28 3 17 4 7 Z"/>' +
      '<path d="M5 9 C14 15 24 22 32 27 C40 22 50 15 59 9"/>' +
      '<path d="M8 36 C15 31 22 26 28 22" stroke-width="1.4" opacity="0.45"/>' +
      '<path d="M56 36 C49 31 42 26 36 22" stroke-width="1.4" opacity="0.45"/>' +
      '</g></svg>';
    return el;
  };

  const placeAt = (el) => { // позиция без видимости: задаётся сразу при создании
    el.style.left = rand(1, 90).toFixed(1) + '%';
    el.style.top = rand(2, 88).toFixed(1) + '%';
  };

  const place = (el) => {
    placeAt(el);
    el.style.opacity = rand(0.45, 0.9).toFixed(2);
  };

  // цикл: проявиться → повисеть → погаснуть → пауза → снова в новом месте
  const cycle = (el) => {
    place(el);
    setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => cycle(el), rand(2500, 12000));
    }, rand(2500, 9000));
  };

  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (let i = 0; i < COUNT; i++) {
    const el = makeEnvelope();
    placeAt(el); // конвертик «висит» на месте с самого начала, видимость — по циклу
    layer.appendChild(el);
    if (reduced) {
      el.style.opacity = rand(0.3, 0.6).toFixed(2); // при reduce-motion — неподвижная картинка
    } else {
      setTimeout(() => cycle(el), rand(0, 9000)); // разнесём появления по времени
    }
  }
}

startEnvelopeRain();

/* ---------- Старт: вход и загрузка состояния ---------- */

async function enterReader(email) {
  authScreen.hidden = true;
  appScreen.hidden = false;
  userEmailEl.textContent = email;
  userEmailEl.title = 'Вы вошли как ' + email;

  // Состояние пользователя: источники + история прочтения
  try {
    const state = await apiCall('GET', '/api/state');
    sources = Array.isArray(state.sources) ? state.sources : [];
    seen = state.seen && typeof state.seen === 'object' ? state.seen : {};
  } catch (err) {
    if (err.status === 401) { showAuth(); return; }
    showStatus('Не удалось загрузить данные: ' + err.message, 'error');
    return;
  }

  editingUrl = null;
  activeUrl = null;
  renderSources();
  const first = sources[0];
  if (first) {
    selectSource(first.url);
  } else {
    showStatus('Источников пока нет — добавьте первый ссылкой слева.', 'info');
  }
  refreshAllSources(); // сразу показать, где появились новые посты
}

// Есть ли уже сессия — пробуем сразу при загрузке страницы
(async function boot() {
  try {
    const me = await apiCall('GET', '/api/me');
    await enterReader(me.email);
  } catch (err) {
    if (err.status === 401) showAuth();
    else {
      // Сервер недоступен — всё равно показываем форму входа; ошибка будет при отправке
      showAuth();
    }
  }
})();