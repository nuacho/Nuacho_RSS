'use strict';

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
let editingUrl = null; // URL источника, который сейчас переименовывают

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
}

themeBtn.addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
  applyTheme(next);
});

applyTheme(document.documentElement.getAttribute('data-theme') || 'light');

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
  for (const src of sources) {
    const item = document.createElement('div');
    item.className = 'source' + (src.url === activeUrl ? ' active' : '');

    // Режим переименования: вместо названия — поле ввода
    if (editingUrl === src.url) {
      item.appendChild(makeRenameInput(src));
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

    btn.title = src.url + '\nДвойной клик — переименовать';
    btn.addEventListener('click', () => selectSource(src.url));
    btn.addEventListener('dblclick', () => startRename(src.url));

    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'source-rename';
    rename.textContent = '✎';
    rename.title = 'Переименовать источник';
    rename.addEventListener('click', (e) => {
      e.stopPropagation();
      startRename(src.url);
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

function startRename(url) {
  editingUrl = url;
  renderSources();
}

// Поле инлайн-переименования источника:
// Enter или уход из поля — сохранить, Esc — отменить
function makeRenameInput(src) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'source-rename-input';
  input.value = src.name || '';
  input.placeholder = src.url;
  input.maxLength = 60;
  let closed = false;

  const finish = (save) => {
    if (closed) return;
    closed = true;
    if (save) {
      src.name = input.value.trim();
      saveSources();
    }
    editingUrl = null;
    renderSources();
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));

  // Фокус — после вставки в DOM
  requestAnimationFrame(() => { input.focus(); input.select(); });
  return input;
}

function selectSource(url) {
  activeUrl = url;
  renderSources();
  loadFeed(url);
}

function removeSource(url) {
  sources = sources.filter((s) => s.url !== url);
  if (editingUrl === url) editingUrl = null; // удаляемый источник не должен оставаться в режиме переименования
  delete newCounts[url];
  delete seen[url];
  saveSources();
  if (activeUrl === url) {
    activeUrl = null;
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
    selectSource(url); // уже добавлен — просто открываем
  } else {
    sources.push({ url, name: '' });
    saveSources();
    selectSource(url);
  }
  newUrlInput.value = '';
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
    const resp = await fetch('/api/preview?url=' + encodeURIComponent(articleUrl));
    if (!resp.ok) return;
    const data = await resp.json();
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
    const resp = await fetch('/api/article?url=' + encodeURIComponent(articleUrl));
    if (resp.ok) data = await resp.json();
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

  // Полный текст — по кнопке, разворачивается в самом ридере (не на сайте источника)
  if (data.content && !bodyEl.querySelector('.content')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toggle';
    btn.textContent = 'Читать полностью';
    const content = document.createElement('div');
    content.className = 'content';
    content.hidden = true;
    content.innerHTML = sanitizeHtml(data.content);
    btn.addEventListener('click', () => {
      content.hidden = !content.hidden;
      btn.textContent = content.hidden ? 'Читать полностью' : 'Свернуть';
    });
    bodyEl.appendChild(btn);
    bodyEl.appendChild(content);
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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toggle';
    btn.textContent = 'Показать полностью';
    body.appendChild(btn);

    const content = document.createElement('div');
    content.className = 'content';
    content.hidden = true;
    content.innerHTML = sanitizeHtml(post.content);
    body.appendChild(content);

    // Разворачивание/сворачивание полного текста
    btn.addEventListener('click', () => {
      content.hidden = !content.hidden;
      btn.textContent = content.hidden ? 'Показать полностью' : 'Свернуть';
    });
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
    const resp = await fetch('/api/article?url=' + encodeURIComponent(post.link));
    const data = await resp.json();
    if (!resp.ok) {
      btn.textContent = 'Не удалось загрузить: ' + (data.error || ('ошибка ' + resp.status));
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
    const content = document.createElement('div');
    content.className = 'content';
    content.innerHTML = sanitizeHtml(data.content);
    bodyEl.appendChild(content);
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
    const resp = await fetch('/api/feed?url=' + encodeURIComponent(url));
    const data = await resp.json();
    if (!resp.ok) {
      showStatus(data.error || ('Ошибка ' + resp.status), 'error');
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
    showStatus('Не удалось связаться с сервером: ' + err.message, 'error');
  }
}

/* ---------- Автообновление фидов: бейджи новых постов ---------- */

const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // проверяем источники каждые 5 минут
const SEEN_KEY = 'rss-reader-seen';
const SEEN_LIMIT = 500; // максимум ссылок на источник в «просмотренных»

let seen = loadSeen(); // url -> [ссылки постов, которые пользователь уже открывал]
let newCounts = {};    // url -> количество новых постов (для бейджа в столбике)
let lastRefreshAt = 0;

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

// Не перерисовываем столбик, пока пользователь переименовывает источник
function refreshSourcesUI() {
  if (!editingUrl) renderSources();
}

// Тихо проверить один источник: обновить бейдж, не трогая открытый фид
async function checkSource(src) {
  try {
    const resp = await fetch('/api/feed?url=' + encodeURIComponent(src.url));
    if (!resp.ok) return;
    const data = await resp.json();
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
  } catch { /* ошибка одного источника не мешает остальным */ }
}

async function refreshAllSources() {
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

/* ---------- Старт ---------- */

renderSources();
const first = sources[0];
if (first) selectSource(first.url);
refreshAllSources(); // сразу показать, где появились новые посты
