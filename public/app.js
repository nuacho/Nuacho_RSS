'use strict';

/* Версия рядом с заголовком «📰 NUACHO RSS» */
const APP_VERSION = '1.3.13';

document.querySelectorAll('.app-version').forEach(el => { el.textContent = 'v' + APP_VERSION; });

const STORE_KEY = 'rss-reader-sources';

// Источники по умолчанию (при первом запуске или сбросе хранилища)
const DEFAULT_SOURCES = [
  { url: '/sample.xml', name: 'Демо-поток' },
  { url: 'https://lenta.ru/rss', name: 'Lenta.ru' },
  { url: 'https://habr.com/ru/rss/articles/', name: 'Habr' },
  { url: 'https://news.ycombinator.com/rss', name: 'Hacker News' },
  { url: 'https://xkcd.com/rss.xml', name: 'xkcd' },
];

let sources = loadSources();
let activeUrl = null; // какой источник сейчас открыт
let currentFeedPosts = []; // посты открытого фида (для «пометить всё как прочитанное»)
let editingUrl = null; // URL источника, который сейчас правят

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
  // В APK статус-бар красим под тему (в браузере моста нет — просто пропускаем)
  if (window.AndroidBridge && typeof window.AndroidBridge.setStatusBar === 'function') {
    try { window.AndroidBridge.setStatusBar(dark); } catch (e) { /* не критично */ }
  }
}

themeBtn.addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
  applyTheme(next);
});

applyTheme(document.documentElement.getAttribute('data-theme') || 'light');

/* ---------- Режим API: сервер (десктоп) или нативный мост (Android APK) ----------
   В APK тот же фронтенд лежит в assets, а вместо сервера его заменяет нативный
   прокси: запросы к /native/raw?url=... перехватывает MainActivity и отдаёт
   содержимое страницы. Разбирают потоки парсеры из <script> (RSSParser / RSSArticle). */

const NATIVE = typeof window.AndroidBridge !== 'undefined';
const MAX_POSTS = 100; // как на сервере: показываем не больше этого числа постов

/**
 * Читаем JSON-ответ сервера. Если пришёл не JSON (например, HTML-страница
 * ошибки прокси/CDN вместо тела 5xx), показываем HTTP-статус и начало ответа —
 * по голому «Сервер вернул не JSON» было непонятно, что произошло.
 */
async function readJsonSafe(resp) {
  const text = await resp.text().catch(() => '');
  try {
    return JSON.parse(text);
  } catch {
    const snippet = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    return { error: 'Не JSON-ответ от сервера (HTTP ' + resp.status + ')' + (snippet ? ': ' + snippet : '') };
  }
}

/** Единый вызов API: { ok, status, data } — для сервера и для Android одинаково */
async function fetchApi(kind, target) {
  if (NATIVE) {
    try {
      return { ok: true, status: 200, data: await nativeApi(kind, target) };
    } catch (err) {
      return { ok: false, status: err.status || 0, data: { error: err.message } };
    }
  }
  const resp = await fetch('/api/' + kind + '?url=' + encodeURIComponent(target));
  const data = await readJsonSafe(resp);
  return { ok: resp.ok, status: resp.status, data };
}

/** Android: тянет содержимое через нативный прокси и разбирает его в приложении */
async function nativeApi(kind, target) {
  const http = /^https?:\/\//i.test(target);
  let text;
  if (http) {
    const resp = await fetch('/native/raw?url=' + encodeURIComponent(target));
    if (!resp.ok) {
      throw Object.assign(new Error('Источник ответил ошибкой: ' + resp.status), { status: resp.status });
    }
    text = await resp.text();
  } else {
    // Локальный файл внутри приложения (например, /sample.xml)
    const resp = await fetch(target);
    if (!resp.ok) throw Object.assign(new Error('Локальный файл не найден: ' + target), { status: 404 });
    text = await resp.text();
  }

  if (kind === 'feed') {
    let result;
    try {
      result = window.RSSParser.parseFeed(text, http ? target : null);
    } catch (err) {
      throw Object.assign(new Error('Не удалось разобрать поток: ' + err.message), { status: 422 });
    }
    if (!result.posts.length) {
      throw Object.assign(new Error('Поток загружен, но постов в нём не найдено (возможно, это не RSS/Atom)'), { status: 422 });
    }
    const truncated = result.posts.length > MAX_POSTS;
    if (truncated) result.posts = result.posts.slice(0, MAX_POSTS);
    return { ...result, truncated };
  }
  if (kind === 'article') return window.RSSArticle.extractArticle(text, target);
  return { image: window.RSSArticle.extractPreviewImage(text, target) };
}

/* ---------- Хранилище источников ---------- */

function loadSources() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        const valid = arr.filter((s) => s && typeof s.url === 'string' && s.url);
        if (valid.length) return valid.map((s) => ({ url: s.url, name: s.name || '' }));
      }
    }
  } catch { /* повреждённое хранилище — начинаем заново */ }
  return DEFAULT_SOURCES.map((s) => ({ ...s }));
}

function saveSources() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(sources));
  } catch { /* приватный режим и т.п. — не критично */ }
}

/* ---------- Отрисовка столбика источников ---------- */

function renderSources() {
  sourceListEl.textContent = '';
  badgeRows.clear(); // реестр бейджей пересобираем при каждой отрисовке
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

    // Родная иконка сайта слева от названия: сервер скачивает её через
    // /api/favicon и кэширует; не загрузилась — картинка скрывается сама
    const icon = document.createElement('img');
    icon.className = 'source-icon';
    icon.setAttribute('loading', 'lazy');
    icon.alt = '';
    icon.src = '/api/favicon?url=' + encodeURIComponent(src.url);
    icon.addEventListener('error', () => icon.remove(), { once: true });
    btn.insertBefore(icon, btn.firstChild);

    // Бейдж: если появились непрочитанные посты — жирное имя и счётчик «(N)».
    // Счётчик стоит ПЕРЕД названием (сразу за иконкой): у длинного названия
    // ellipsis отсекает хвост, и счётчик в конце строки был бы не виден.
    // Span создаём всегда (пустой при нуле): фоновый цикл точечно меняет только
    // его текст и класс, не перерисовывая строку — прокрутка столбика не сбрасывается.
    const cnt = document.createElement('span');
    cnt.className = 'source-count';
    btn.insertBefore(cnt, icon.nextSibling);
    badgeRows.set(src.url, { btn, cnt });
    applySourceBadge(src.url);

    btn.title = src.url + '\nДвойной клик — изменить название и ссылку';
    btn.addEventListener('click', () => selectSource(src.url, { slide: true }));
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

  const finish = (save) => {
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
      src.url = newUrl;
      src.name = nameInput.value.trim();
      saveSources();

      if (oldUrl !== newUrl) {
        // Ссылку исправили: переносим историю прочтения и счётчик новых постов
        // на новый адрес, иначе прогресс чтения по этому фиду потеряется
        const oldSeen = Array.isArray(seen[oldUrl]) ? seen[oldUrl] : [];
        const curSeen = Array.isArray(seen[newUrl]) ? seen[newUrl] : [];
        const merged = [...new Set([...curSeen, ...oldSeen])].slice(0, SEEN_LIMIT);
        delete seen[oldUrl];
        if (merged.length) seen[newUrl] = merged;
        saveSeen();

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

/* ---------- Мобильный режим: список источников ↔ фиды ----------
   На узком экране (≤760px) столбик и фиды — две полноэкранные панели:
   по нажатию на источник список уезжает влево, фиды въезжают справа
   (класс body.feed-open в CSS). Возврат — кнопка «← Источники» или
   аппаратная «назад»: при открытии кладём запись в history, popstate
   её снимает и возвращает список. */

const feedBackBtn = document.getElementById('feed-back');
const isMobileView = () => matchMedia('(max-width: 760px)').matches;

function openFeedView() {
  if (!isMobileView()) return; // на широком экране обе колонки и так видны
  if (!document.body.classList.contains('feed-open')) {
    document.body.classList.add('feed-open');
    history.pushState({ feedOpen: true }, ''); // аппаратная «назад» закроет фид
  }
  const mainEl = document.querySelector('main');
  if (mainEl) mainEl.scrollTop = 0; // новый фид — всегда с начала
}

function closeFeedView() {
  if (!document.body.classList.contains('feed-open')) return;
  document.body.classList.remove('feed-open');
  // Гасим запись истории, добавленную при открытии, иначе следующая
  // кнопка «назад» просто выйдет из приложения вместо возврата к спискам
  if (history.state && history.state.feedOpen) history.back();
}

feedBackBtn.addEventListener('click', closeFeedView);

window.addEventListener('popstate', () => {
  // Аппаратная кнопка «назад» (история) — закрываем открытый фид
  document.body.classList.remove('feed-open');
});

function selectSource(url, opts) {
  activeUrl = url;
  renderSources();
  loadFeed(url);
  if (opts && opts.slide) openFeedView(); // слайд только по явному действию
}

function removeSource(url) {
  sources = sources.filter((s) => s.url !== url);
  if (editingUrl === url) editingUrl = null; // удаляемый источник не должен оставаться в режиме правки
  delete newCounts[url];
  delete seen[url];
  saveSources();
  if (activeUrl === url) {
    activeUrl = null;
    closeFeedView(); // удалённый фид был открыт — возвращаемся к списку
    feedInfo.hidden = true;
    postsEl.textContent = '';
    newPostsBanner.hidden = true;
    showStatus('Источник удалён. Выберите другой слева.', 'info');
  }
  renderSources();
}

addForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const url = newUrlInput.value.trim();
  if (!url) return;
  const existing = sources.find((s) => s.url === url);
  if (existing) {
    selectSource(url, { slide: true }); // уже добавлен — просто открываем
  } else {
    sources.push({ url, name: '' });
    saveSources();
    selectSource(url, { slide: true });
  }
  newUrlInput.value = '';
});

/* ---------- Экспорт / импорт подписок ----------
   Формат файла: { app: 'rss-reader', version: 1, exportedAt: …, sources: [{url, name}] }.
   Тем же файлом можно перенести подписки в Android-приложение и обратно. */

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

  // Android: файл сохраняет нативная сторона (в WebView скачивание blob недоступно)
  if (NATIVE && window.AndroidBridge && typeof window.AndroidBridge.exportSubs === 'function') {
    try {
      window.AndroidBridge.exportSubs(json);
      showStatus('Подписки сохранены в папку «Загрузки»', 'info');
      return;
    } catch { /* падаем на обычное скачивание ниже */ }
  }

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
  try {
    const data = JSON.parse(await file.text());
    const arr = Array.isArray(data) ? data : (data && Array.isArray(data.sources) ? data.sources : null);
    if (!arr) throw new Error('это не файл подписок');

    const known = new Set(sources.map((s) => s.url));
    for (const s of arr) {
      if (!s || typeof s.url !== 'string' || !s.url.trim()) { skipped++; continue; }
      const url = s.url.trim();
      if (known.has(url)) { skipped++; continue; } // дубликат — пропускаем
      sources.push({ url, name: typeof s.name === 'string' ? s.name : '' });
      known.add(url);
      added++;
    }

    if (added) {
      saveSources();
      renderSources();
      showStatus('Импортировано источников: ' + added +
        (skipped ? ' · пропущено (дубликаты/ошибки): ' + skipped : ''), 'info');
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

/* ---------- Картинки через серверный прокси ---------- */

// Некоторые CDN (Lifehacker, GeekWire) блокируют загрузку картинок по региону:
// браузер получает 403, хотя сервер их скачивает нормально. Поэтому внешние
// ссылки картинок ведём через свой прокси /api/img. Свой origins (демо-фиды)
// не трогаем — они грузятся напрямую.
function proxiedImgUrl(u) {
  const raw = String(u || '').trim();
  if (!raw || /^(javascript:|data:|blob:|#)/i.test(raw)) return null;
  let abs;
  try { abs = new URL(raw, location.href).href; } catch { return null; }
  if (!/^https?:/i.test(abs)) return null;
  try { if (new URL(abs).origin === location.origin) return null; } catch { return null; }
  return '/api/img?url=' + encodeURIComponent(abs);
}

// srcset — перечисление пар «URL дескриптор» через запятую; правим каждый URL.
function proxiedSrcset(value) {
  return value.split(',').map((part) => {
    const t = part.trim();
    if (!t) return part;
    const sp = t.lastIndexOf(' ');
    const url = sp > 0 ? t.slice(0, sp) : t;
    const desc = sp > 0 ? t.slice(sp) : '';
    const p = proxiedImgUrl(url);
    return p ? p + desc : part;
  }).join(', ');
}

// Заменяет src/srcset у <img> и srcset у <source> на прокси-ссылки
function rewriteMediaUrls(html) {
  return html
    .replace(/<img\b[^>]*>/gi, (tag) =>
      tag
        .replace(/\bsrc\s*=\s*"([^"]*)"/gi, (m, u) => {
          const p = proxiedImgUrl(u);
          return p ? 'src="' + p + '"' : m;
        })
        .replace(/\bsrc\s*=\s*'([^']*)'/gi, (m, u) => {
          const p = proxiedImgUrl(u);
          return p ? "src='" + p + "'" : m;
        })
        .replace(/\bsrcset\s*=\s*"([^"]*)"/gi, (m, v) => 'srcset="' + proxiedSrcset(v) + '"')
        .replace(/\bsrcset\s*=\s*'([^']*)'/gi, (m, v) => "srcset='" + proxiedSrcset(v) + "'"))
    .replace(/<source\b[^>]*>/gi, (tag) =>
      tag
        .replace(/\bsrcset\s*=\s*"([^"]*)"/gi, (m, v) => 'srcset="' + proxiedSrcset(v) + '"')
        .replace(/\bsrcset\s*=\s*'([^']*)'/gi, (m, v) => "srcset='" + proxiedSrcset(v) + "'"));
}

// Очистка HTML потока от опасного контента: выкидываем script/iframe и обработчики.
// Ссылки поста принудительно открываем в новой вкладке: иначе клик по фото
// (он обёрнут в <a href="картинка-full-size">) уводит с ридера в той же вкладке.
function sanitizeHtml(html) {
  return rewriteMediaUrls(
    html
      .replace(/<(script|iframe|object|embed|form|link|meta|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<(script|iframe|object|embed|form|link|meta|style)[^>]*\/?>/gi, '')
      .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/(href|src)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi, '$1="#"')
      .replace(/<a\b[^>]*>/gi, (tag) =>
        /\btarget\s*=/i.test(tag) ? tag : tag.replace(/^<a\b/i, '<a target="_blank" rel="noopener noreferrer"'))
  );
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
  img.src = proxiedImgUrl(imageUrl) || imageUrl; // чужой CDN может быть заблокирован — через прокси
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

// Счётчик загрузок: если пользователь быстро переключается между источниками,
// устаревший ответ (пришёл, когда уже открыт другой источник) отбрасываем
let feedLoadSeq = 0;

async function loadFeed(url) {
  const mySeq = ++feedLoadSeq;
  hideStatus();
  feedInfo.hidden = true;
  postsEl.textContent = '';
  currentFeedPosts = []; // старый фид убран, кнопка появится после загрузки нового
  newPostsBanner.hidden = true; // баннер «новых постов» прячем на время загрузки
  showStatus('Загружаю поток…', 'info');

  try {
    const res = await fetchApi('feed', url);
    if (mySeq !== feedLoadSeq) return; // открыли другой источник — ответ не нужен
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
      saveSources();
    }

    // Первое открытие: текущие посты — базовая линия, «новыми» не считаем.
    // Дальше пост считается прочитанным по клику: неоткрытые остаются с
    // голубым фоном в правой колонке, в столбике — жирное имя со счётчиком
    if (!Array.isArray(seen[url])) {
      seen[url] = data.posts.map((p) => p && p.link).filter(Boolean).slice(0, SEEN_LIMIT);
      saveSeen();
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
    if (mySeq !== feedLoadSeq) return; // ошибка устаревшего запроса — не мешаем текущему фиду
    showStatus((NATIVE ? 'Не удалось загрузить поток: ' : 'Не удалось связаться с сервером: ') + err.message, 'error');
  }
}

/* ---------- Автообновление фидов: бейджи новых постов ---------- */

const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // проверяем источники каждые 5 минут
const SEEN_KEY = 'rss-reader-seen';
const SEEN_LIMIT = 500; // максимум ссылок на источник в «просмотренных»

let seen = loadSeen(); // url -> [ссылки постов, которые пользователь уже открывал]
let newCounts = {};    // url -> количество новых постов (для бейджа в столбике)
let lastRefreshAt = 0;

/* Точечное обновление бейджей без перерисовки всего столбика.
   Раньше фоновый цикл менял newCounts, но новый счётчик рисовался только
   когда заканчивалась проверка ВСЕХ источников (а их может быть 700+ — это
   минуты). Из-за этого бейдж «появлялся» лишь после тапа по источнику: тап
   вызывает загрузку фида, а та — полную перерисовку. Теперь каждая строка
   запоминает свои элементы (badgeRows), и checkSource точечно обновляет
   счётчики — дёшево и прокрутка столбика не сбрасывается. */
const badgeRows = new Map();   // url -> { btn, cnt }
let badgeSyncTimer = null;
const BADGE_SYNC_MS = 250;     // во время цикла — не чаще ~4 обновлений в секунду

/** Привести бейдж одного источника в соответствие с newCounts */
function applySourceBadge(url) {
  const row = badgeRows.get(url);
  if (!row) return; // строка не отрисована (режим правки и т.п.)
  const n = newCounts[url];
  if (n) {
    row.btn.classList.add('unread');
    row.cnt.textContent = '(' + n + ') ';
  } else {
    row.btn.classList.remove('unread');
    row.cnt.textContent = '';
  }
}

/** Пройти по всем отрисованным бейджам и обновить их по текущему newCounts */
function syncBadges() {
  for (const url of badgeRows.keys()) applySourceBadge(url);
}

/** Сократить частые вызовы: не больше одного syncBadges за BADGE_SYNC_MS */
function scheduleBadgeSync() {
  if (badgeSyncTimer) return;
  badgeSyncTimer = setTimeout(() => {
    badgeSyncTimer = null;
    syncBadges();
  }, BADGE_SYNC_MS);
}

function loadSeen() {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') return obj;
    }
  } catch { /* повреждённое хранилище — начинаем заново */ }
  return {};
}

function saveSeen() {
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* не критично */ }
}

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
  saveSeen();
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
  saveSeen();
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
      saveSeen();
      return;
    }

    const n = countNew(src.url, data.posts);
    if (n) newCounts[src.url] = n;
    else delete newCounts[src.url];
    scheduleBadgeSync(); // точечно показать счётчик, не дожидаясь конца цикла
  } catch { /* ошибка одного источника не мешает остальным */ }
}

// Сколько источников проверять одновременно. Источников может быть много
// (700+), и Promise.all сразу по всем забивает все соединения браузера
// (~6 на origin) и голодает запрос на открытие фида по тапу.
const REFRESH_CONCURRENCY = 4;
let refreshRunning = false; // защита от накопления: прошлый цикл ещё идёт — новый пропускаем

async function refreshAllSources() {
  if (refreshRunning) return; // предыдущий цикл ещё не закончился — не накапливаем
  refreshRunning = true;
  lastRefreshAt = Date.now();
  try {
    for (let i = 0; i < sources.length; i += REFRESH_CONCURRENCY) {
      await Promise.all(sources.slice(i, i + REFRESH_CONCURRENCY).map(checkSource));
    }
  } finally {
    refreshRunning = false;
  }
  syncBadges(); // финальная сверка бейджей — без полной перерисовки (не сбрасываем прокрутку)
  updateNewBanner();
}

setInterval(refreshAllSources, REFRESH_INTERVAL_MS);

// Если вкладку долго не было видно — проверить сразу при возврате
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastRefreshAt > REFRESH_INTERVAL_MS) {
    refreshAllSources();
  }
});

/* ---------- Старт ---------- */

renderSources();
const first = sources[0];
if (first) selectSource(first.url);
refreshAllSources(); // сразу показать, где появились новые посты
