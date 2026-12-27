'use strict';

/* Серверная версия RSS reader.
   Отличия от десктопной: источники и история прочтения живут на сервере
   (SQLite, привязаны к аккаунту), а не в localStorage. Before всего —
   вход/регистрация; после — тот же ридер, что и в десктопной версии. */

/* Версия рядом с заголовком «📰 NUACHO RSS» (на экране входа и в столбике).
   При сборке APK build.ps1 подставляет сюда versionName из AndroidManifest.xml. */
const APP_VERSION = '1.3.16';

document.querySelectorAll('.app-version').forEach(el => { el.textContent = 'v' + APP_VERSION; });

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

/** Запрос к API с JSON-телом; при ошибке бросает исключение с текстом от сервера */
async function apiCall(method, path, body) {
  const resp = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await readJsonSafe(resp);
  if (!resp.ok) {
    throw Object.assign(new Error(data.error || ('Ошибка ' + resp.status)), { status: resp.status });
  }
  return data;
}

/** Единый вызов прокси (feed/article/preview) — как в десктопной версии */
async function fetchApi(kind, target) {
  const resp = await fetch('/api/' + kind + '?url=' + encodeURIComponent(target));
  const data = await readJsonSafe(resp);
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

/* ---------- Аватар: свой значок рядом с email ----------
   Картинка хранится в localStorage как base64 — сервер не меняем; ключ
   с email, чтобы у каждого аккаунта был свой аватар. При выборе файла
   картинка уменьшается до 256 px, иначе base64 мог бы не влезть в квоту. */

const AVATAR_KEY_PREFIX = 'rss-reader-avatar:';
const AVATAR_MAX_SIDE = 256;                    // сторона уменьшенной картинки, px
const AVATAR_MAX_FILE_BYTES = 12 * 1024 * 1024; // крупнее — не читаем вовсе

const avatarBtn = document.getElementById('avatar-btn');
const avatarImg = document.getElementById('avatar-img');
const avatarLetter = document.getElementById('avatar-letter');
const avatarFileInput = document.getElementById('avatar-file');
let avatarEmail = '';

function avatarStorageKey(email) {
  return AVATAR_KEY_PREFIX + (email || '');
}

/** Показать аватар текущего аккаунта: картинка или первая буква email */
function renderAvatar(email) {
  avatarEmail = String(email || '');
  let saved = null;
  try { saved = localStorage.getItem(avatarStorageKey(avatarEmail)); } catch (e) { /* хранилище недоступно */ }
  if (saved && /^data:image\//.test(saved)) {
    avatarImg.src = saved;
    avatarImg.hidden = false;
    avatarLetter.hidden = true;
  } else {
    avatarImg.removeAttribute('src');
    avatarImg.hidden = true;
    avatarLetter.hidden = false;
    avatarLetter.textContent = (avatarEmail.trim().charAt(0) || '?').toUpperCase();
  }
  avatarBtn.title = avatarEmail ? 'Аватар: ' + avatarEmail : 'Изменить аватар';
}

/** Файл-картинка -> data URL (base64), уменьшенный до AVATAR_MAX_SIDE px */
function fileToAvatarDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('не удалось прочитать файл'));
    reader.onload = () => {
      const raw = String(reader.result || '');
      if (!/^data:image\//.test(raw)) { reject(new Error('нужен файл-картинка')); return; }
      const img = new Image();
      img.onerror = () => resolve(raw); // не декодировалось — сохраним как есть
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (!w || !h) { resolve(raw); return; }
          const scale = Math.min(1, AVATAR_MAX_SIDE / Math.max(w, h));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          const ctx = canvas.getContext('2d');
          if (!ctx) { resolve(raw); return; }
          ctx.fillStyle = '#ffffff'; // прозрачные места под JPEG — белые, не чёрные
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        } catch (e) { resolve(raw); } // canvas не справился — сохраняем исходник
      };
      img.src = raw;
    };
    reader.readAsDataURL(file);
  });
}

avatarBtn.addEventListener('click', () => avatarFileInput.click());

avatarFileInput.addEventListener('change', async () => {
  const file = avatarFileInput.files && avatarFileInput.files[0];
  avatarFileInput.value = ''; // повторный выбор того же файла снова даст change
  if (!file) return;
  if (!/^image\//.test(file.type || '')) {
    showStatus('Нужен файл картинки (JPEG, PNG, WebP…)', 'error');
    return;
  }
  if (file.size > AVATAR_MAX_FILE_BYTES) {
    showStatus('Картинка слишком большая — максимум 12 МБ', 'error');
    return;
  }
  try {
    const dataUrl = await fileToAvatarDataUrl(file);
    try {
      localStorage.setItem(avatarStorageKey(avatarEmail), dataUrl);
    } catch (e) {
      throw new Error('не хватило места в хранилище');
    }
    renderAvatar(avatarEmail);
    showStatus('Аватар сохранён', 'info');
  } catch (err) {
    showStatus('Не удалось сохранить аватар: ' + err.message, 'error');
  }
});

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
  closeFeedView(); // открытый на мобильном фид сбрасываем к списку источников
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

/* ---------- Отрисовка столбика источников (с папками) ---------- */

// Свёрнутые папки: пути запоминаются в localStorage между визитами
const COLLAPSED_FOLDERS_KEY = 'rss-reader-collapsed-folders';
let collapsedFolders = new Set();
try {
  const saved = JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_KEY) || '[]');
  if (Array.isArray(saved)) collapsedFolders = new Set(saved.filter((p) => typeof p === 'string'));
} catch { /* запись повреждена — начинаем с раскрытыми папками */ }

function saveCollapsedFolders() {
  localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify([...collapsedFolders]));
}

function renderSources() {
  sourceListEl.textContent = '';
  badgeRows.clear();       // реестр бейджей пересобираем при каждой отрисовке
  badgeFolders.length = 0;
  renderFolderLevel(sourceListEl, sources, '');
}

/**
 * Рендерит источники в контейнер: раскладывает по папкам (путь «A/B» =
 * вложенность), сначала группы папок, затем источники без папки; в каждую
 * группу уходит рекурсивно. prefix — путь текущей папки со слэшем на конце
 * ('' — корень столбика).
 */
function renderFolderLevel(container, list, prefix) {
  const groups = new Map(); // ключ папки -> { name, childPrefix }
  const top = [];
  for (const src of list) {
    const folder = String(src.folder || '');
    const rest = folder.startsWith(prefix) ? folder.slice(prefix.length) : null;
    if (!rest) { top.push(src); continue; }
    const slash = rest.indexOf('/');
    const name = slash === -1 ? rest : rest.slice(0, slash);
    if (!name) { top.push(src); continue; } // folder === prefix — страховка
    const key = prefix + name;
    if (!groups.has(key)) groups.set(key, { name, childPrefix: key + '/' });
  }
  for (const [key, group] of groups) container.appendChild(makeFolderGroup(key, group, list));
  for (const src of top) container.appendChild(makeSourceItem(src));
}

/** Сворачиваемая группа папки: стрелка + имя + счётчик фидов */
function makeFolderGroup(key, group, list) {
  const wrap = document.createElement('div');
  wrap.className = 'folder-group';

  const collapsed = collapsedFolders.has(key);
  // Все фиды внутри папки (включая вложенные) — для счётчика и метки непрочитанного
  const inner = list.filter((s) => s.folder === key || s.folder.startsWith(group.childPrefix));
  let unread = 0;
  for (const s of inner) unread += newCounts[s.url] || 0;

  const header = document.createElement('button');
  header.type = 'button';
  header.className = 'folder-header' + (collapsed && unread ? ' unread' : '');
  header.title = collapsed ? 'Развернуть папку' : 'Свернуть папку';

  const arrow = document.createElement('span');
  arrow.className = 'folder-arrow';
  arrow.textContent = collapsed ? '▸' : '▾';

  const name = document.createElement('span');
  name.className = 'folder-name';
  name.textContent = group.name;

  header.append(arrow, name);
  if (inner.length) {
    const cnt = document.createElement('span');
    cnt.className = 'folder-count';
    cnt.textContent = ' (' + inner.length + ')';
    header.appendChild(cnt);
  }

  header.addEventListener('click', () => {
    if (collapsedFolders.has(key)) collapsedFolders.delete(key);
    else collapsedFolders.add(key);
    saveCollapsedFolders();
    renderSources();
  });

  badgeFolders.push({ key, header, innerUrls: inner.map((s) => s.url) });
  wrap.appendChild(header);
  if (!collapsed) {
    const children = document.createElement('div');
    children.className = 'folder-children';
    renderFolderLevel(children, inner, group.childPrefix);
    wrap.appendChild(children);
  }
  return wrap;
}

/** Строка источника: имя + бейдж непрочитанного, кнопки правки и удаления */
function makeSourceItem(src) {
  const item = document.createElement('div');
  item.className = 'source' + (src.url === activeUrl ? ' active' : '');

  // Режим правки: вместо строки — редактор названия и ссылки
  if (editingUrl === src.url) {
    item.appendChild(makeSourceEditor(src));
    return item;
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
  return item;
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
    closeFeedView(); // удалённый фид был открыт — возвращаемся к списку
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
    selectSource(url, { slide: true }); // уже добавлен — просто открываем
    return;
  }
  try {
    await apiCall('POST', '/api/sources', { url, name: '' });
    sources.push({ url, name: '' });
    selectSource(url, { slide: true });
  } catch (err) {
    showStatus('Не удалось добавить источник: ' + err.message, 'error');
  }
});

/* ---------- Экспорт / импорт подписок (OPML + JSON) ----------
   Экспорт строит стандартный файл OPML 2.0 — его импортирует любой
   RSS-ридер (Feedly, Inoreader, Thunderbird и т.п.). Импорт принимает
   и OPML, и старый формат JSON ({ app: 'rss-reader', …, sources: [{url, name}] }),
   поэтому подписки из десктопной версии тоже подхватываются. */

const exportBtn = document.getElementById('export-subs');
const importBtn = document.getElementById('import-subs');
const importFileInput = document.getElementById('import-file');

/** Экранирует значение для вставки в XML-атрибут */
function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

/** Собирает OPML 2.0 из списка источников [{url, name, folder}]:
    пути папок «Родитель/Вложенная» превращаются во вложенные <outline>,
    структура подписок восстанавливается при экспорте. */
function buildOpml(list) {
  // Дерево папок: Map имя -> узел; узел — { children: Map, feeds: [] }
  const root = { children: new Map(), feeds: [] };
  for (const s of list) {
    let node = root;
    for (const part of String(s.folder || '').split('/')) {
      if (!part) continue;
      if (!node.children.has(part)) node.children.set(part, { children: new Map(), feeds: [] });
      node = node.children.get(part);
    }
    node.feeds.push(s);
  }
  const renderNode = (node, depth) => {
    const pad = '  '.repeat(depth);
    const lines = [];
    for (const [title, child] of node.children) {
      lines.push(pad + '<outline text="' + xmlEscape(title) + '">');
      lines.push(...renderNode(child, depth + 1));
      lines.push(pad + '</outline>');
    }
    for (const s of node.feeds) {
      const title = s.name || s.url; // без названия показываем ссылку
      lines.push(pad + '<outline text="' + xmlEscape(title) + '" type="rss"' +
        ' xmlUrl="' + xmlEscape(s.url) + '"/>');
    }
    return lines;
  };
  const outlines = renderNode(root, 2).join('\n');
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<opml version="2.0">\n' +
    '  <head>\n' +
    '    <title>Подписки RSS Reader</title>\n' +
    '    <dateCreated>' + new Date().toUTCString() + '</dateCreated>\n' +
    '  </head>\n' +
    '  <body>\n' + outlines + '\n  </body>\n' +
    '</opml>\n';
}

/** Разбирает OPML: все outline с xmlUrl, с путём папки по вложенности
    («Родитель/Вложенная»). Папки без названия в путь не попадают. */
function parseOpml(text) {
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.querySelector('parsererror')) throw new Error('это не корректный OPML-файл');
  const body = doc.getElementsByTagName('body')[0];
  if (!body) throw new Error('в файле нет списка подписок (нет <body>)');
  const out = [];
  const walk = (node, folder) => {
    for (const el of node.children) {
      if (el.tagName.toLowerCase() !== 'outline') continue;
      const url = el.getAttribute('xmlUrl') || el.getAttribute('xmlurl');
      const title = (el.getAttribute('text') || el.getAttribute('title') || '').trim();
      if (url) {
        out.push({ url: url.trim(), name: title, folder });
      }
      // Вложенная структура: у папки добавляем её имя к пути, фиды идут как есть
      const next = !url && title ? (folder ? folder + '/' + title : title) : folder;
      walk(el, next);
    }
  };
  walk(body, '');
  return out;
}

/** Разбирает файл подписок (OPML или JSON) в список [{url, name, folder?}] */
function parseSubscriptions(text) {
  if (text.trimStart().startsWith('<')) return parseOpml(text);
  const data = JSON.parse(text); // невалидный JSON — исключение пойдёт выше
  const arr = Array.isArray(data) ? data : (data && Array.isArray(data.sources) ? data.sources : null);
  if (!arr) throw new Error('это не файл подписок');
  return arr;
}

/** Ключ для сверки подписок при дедупликации: регистр хоста и хвостовой
    слэш не важны (https://Site.com/feed/ == https://site.com/feed), путь
    остаётся чувствительным к регистру. В базе хранится исходный адрес. */
function dedupeKey(url) {
  let u = String(url).trim();
  const m = u.match(/^([a-z][a-z0-9+.-]*:\/\/[^\/?#]+)(.*)$/i);
  if (m) u = m[1].toLowerCase() + m[2];
  return u.replace(/\/+$/, '');
}

exportBtn.addEventListener('click', () => {
  const opml = buildOpml(sources);
  // Внутри APK скачивание через blob не работает — файл отдаём нативному мосту
  // (сохранит в «Загрузки»); в браузере моста нет — обычная ссылка с download
  if (window.AndroidBridge && typeof window.AndroidBridge.exportFile === 'function') {
    window.AndroidBridge.exportFile('rss-subscriptions.opml', 'text/x-opml', opml);
    showStatus('Подписки (' + sources.length + ') экспортированы в OPML', 'info');
    return;
  }
  const blob = new Blob([opml], { type: 'text/x-opml;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'rss-subscriptions.opml';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  showStatus('Подписки (' + sources.length + ') экспортированы в OPML', 'info');
});

importBtn.addEventListener('click', () => importFileInput.click());

importFileInput.addEventListener('change', async () => {
  const file = importFileInput.files && importFileInput.files[0];
  importFileInput.value = ''; // чтобы одно и то же можно было выбрать повторно
  if (!file) return;

  let added = 0;
  let skipped = 0;
  let failed = 0;
  importBtn.disabled = true; // пока идёт импорт, кнопка «Импорт» неактивна
  importBtn.classList.add('busy');
  try {
    const list = parseSubscriptions(await file.text());

    const known = new Set(sources.map((s) => dedupeKey(s.url)));
    let done = 0;
    for (const s of list) {
      done++;
      // живой индикатор хода импорта
      showStatus('Импорт: ' + done + ' из ' + list.length + '…', 'info');
      if (!s || typeof s.url !== 'string' || !s.url.trim()) { skipped++; continue; }
      const url = s.url.trim();
      const key = dedupeKey(url);
      if (known.has(key)) { skipped++; continue; } // дубликат — пропускаем
      const name = typeof s.name === 'string' ? s.name : '';
      const folder = typeof s.folder === 'string' ? s.folder.trim() : '';
      try {
        await apiCall('POST', '/api/sources', { url, name, folder });
        sources.push({ url, name, folder });
        known.add(key);
        added++;
      } catch {
        failed++; // не удалось (например, дубликат на сервере) — пропускаем
      }
    }

    if (added) {
      renderSources();
      showStatus('Импортировано источников: ' + added +
        (skipped ? ' · пропущено дубликатов: ' + skipped : '') +
        (failed ? ' · не добавлено: ' + failed : ''), 'info');
    } else if (failed) {
      showStatus('Не удалось добавить источники: ' + failed +
        (skipped ? ' · пропущено дубликатов: ' + skipped : ''), 'error');
    } else {
      showStatus('Новых источников нет — всё уже добавлено (пропущено дубликатов: ' + skipped + ')', 'info');
    }
  } catch (err) {
    showStatus('Не удалось импортировать: ' + err.message, 'error');
  } finally {
    importBtn.disabled = false;
    importBtn.classList.remove('busy');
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
// ссылки картинок ведём через свой прокси /api/img. Свой origins (демо-фиды,
// assets APK) не трогаем — они грузятся напрямую.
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
// (он обёрнут в <a href="картинка-full-size">) уводит с ридера в той же вкладке,
// и кнопка «Назад» перезагружает всё приложение.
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

    if (mySeq !== feedLoadSeq) return; // пока ждали syncSeen, открыли другой источник
    renderFeed(data);
  } catch (err) {
    if (mySeq !== feedLoadSeq) return; // ошибка устаревшего запроса — не мешаем текущему фиду
    showStatus('Не удалось связаться с сервером: ' + err.message, 'error');
  }
}

/* ---------- Автообновление фидов: бейджи новых постов ---------- */

const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // проверяем источники каждые 5 минут

let newCounts = {};    // url -> количество новых постов (для бейджа в столбике)
let lastRefreshAt = 0;

/* Точечное обновление бейджей без перерисовки всего столбика.
   Раньше фоновый цикл менял newCounts, но новый счётчик рисовался только
   когда заканчивалась проверка ВСЕХ источников (а их может быть 700+ — это
   минуты). Из-за этого бейдж «появлялся» лишь после тапа по источнику: тап
   вызывает loadFeed, а тот — полную перерисовку. Теперь каждая отрисованная
   строка и заголовок папки запоминают свои элементы (badgeRows/badgeFolders),
   и checkSource точечно обновляет счётчики — дёшево и прокрутка не сбрасывается. */
const badgeRows = new Map();   // url -> { btn, cnt }
const badgeFolders = [];       // [{ key, header, innerUrls }]
let badgeSyncTimer = null;
const BADGE_SYNC_MS = 250;     // во время цикла — не чаще ~4 обновлений в секунду

/** Привести бейдж одного источника в соответствие с newCounts */
function applySourceBadge(url) {
  const row = badgeRows.get(url);
  if (!row) return; // строка не отрисована (в свёрнутой папке или в режиме правки)
  const n = newCounts[url];
  if (n) {
    row.btn.classList.add('unread');
    row.cnt.textContent = '(' + n + ') ';
  } else {
    row.btn.classList.remove('unread');
    row.cnt.textContent = '';
  }
}

/** Привести заголовок папки в соответствие с newCounts (жирнение при свёрнутости) */
function applyFolderBadge(folder) {
  let unread = 0;
  for (const u of folder.innerUrls) unread += newCounts[u] || 0;
  const collapsed = collapsedFolders.has(folder.key);
  folder.header.classList.toggle('unread', collapsed && unread > 0);
}

/** Пройти по всем отрисованным бейджам и обновить их по текущему newCounts */
function syncBadges() {
  for (const url of badgeRows.keys()) applySourceBadge(url);
  for (const folder of badgeFolders) applyFolderBadge(folder);
}

/** Сократить частые вызовы: не больше одного syncBadges за BADGE_SYNC_MS */
function scheduleBadgeSync() {
  if (badgeSyncTimer) return;
  badgeSyncTimer = setTimeout(() => {
    badgeSyncTimer = null;
    syncBadges();
  }, BADGE_SYNC_MS);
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
    scheduleBadgeSync(); // точечно показать счётчик, не дожидаясь конца цикла
  } catch { /* ошибка одного источника не мешает остальным */ }
}

// Сколько источников проверять одновременно. Источников может быть много
// (700+), и Promise.all сразу по всем забивает соединение (в APK — пул из
// 8 потоков нативного моста) и голодает запрос на открытие фида по тапу.
// Ограничение держит половину слотов свободными для активных действий.
const REFRESH_CONCURRENCY = 4;
let refreshRunning = false; // защита от накопления: прошлый цикл ещё идёт — новый пропускаем

async function refreshAllSources() {
  if (appScreen.hidden) return; // не авторизованы — проверять нечего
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

/* ---------- Разноцветные снежинки на экране входа ----------
   Снежинки разных размеров падают сверху вниз с лёгким покачиванием
   и переваливанием. Фигура снежинки (flakeShape) описана в index.html,
   а цвет задаётся классом c0–c7 в style.css: в светлой теме оттенки
   тёмные и насыщенные, в тёмной — светлые пастельные. Здесь —
   случайные параметры каждой снежинки. */

function startSnowfall() {
  const layer = document.getElementById('snow');
  if (!layer || layer.childElementCount) return;

  const rand = (min, max) => min + Math.random() * (max - min);
  const COUNT = 42;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  for (let i = 0; i < COUNT; i++) {
    const el = document.createElement('div');
    el.className = 'flake';
    el.style.left = rand(0, 98).toFixed(1) + '%';
    el.style.fontSize = Math.round(rand(10, 30)) + 'px';
    el.classList.add('c' + Math.floor(Math.random() * 8)); // цвет — классами c0–c7 (style.css)
    el.style.opacity = rand(0.55, 0.95).toFixed(2);
    el.innerHTML = '<svg aria-hidden="true"><use href="#flakeShape"/></svg>';
    if (reduced) {
      el.style.top = rand(2, 96).toFixed(1) + '%'; // при reduce-motion — неподвижная картинка
    } else {
      const fall = rand(8, 17);     // секунд на весь путь сверху донизу
      const sway = rand(2.6, 5.2);  // период покачивания
      const delay = -rand(0, fall); // отрицательная задержка: старт в середине полёта
      el.style.animationDuration = fall.toFixed(1) + 's';
      el.style.animationDelay = delay.toFixed(1) + 's';
      const svg = el.firstElementChild;
      svg.style.animationDuration = sway.toFixed(1) + 's';
      svg.style.animationDelay = delay.toFixed(1) + 's';
    }
    layer.appendChild(el);
  }
}

startSnowfall();

/* ---------- Еловая гирлянда по контуру формы + вплетённая лента ----------
   Вокруг карточки строится одна непрерывная еловая веточка: стебель-
   окаймление идёт вдоль всего периметра, иголки — с двух сторон. В эту
   веточку вплетена красно-белая полосатая лента: иглы делятся на два
   слоя — один под лентой, другой поверх неё (диагональное чередование),
   — и получается эффект плетения. Гирлянда строится динамически: размер
   формы свой у каждого экрана, а при смене вкладки «Вход»/«Регистрация»
   карточка меняет высоту — поэтому перестройка по ResizeObserver. */

function buildBranchFrame() {
  const screenEl = document.getElementById('auth-screen');
  const wrap = document.querySelector('.auth-wrap');
  const svg = document.getElementById('branchFrame');
  if (!screenEl || !wrap || !svg || screenEl.hidden) return;

  const wr = wrap.getBoundingClientRect();
  if (wr.width < 60 || wr.height < 60) return; // форма ещё скрыта или пуста

  // Сколько реально места вокруг карточки (отступы экрана): гирлянда
  // ужимается на узких экранах, чтобы не обрезаться краями
  const sr = screenEl.getBoundingClientRect();
  const avail = Math.min(wr.left - sr.left, sr.right - wr.right,
                         wr.top - sr.top, sr.bottom - wr.bottom);
  const s = Math.max(0.45, Math.min(1, (avail - 4) / 28));
  const PAD = Math.max(5, Math.round(12 * s));   // расстояние карточка → стебель
  const REACH = Math.max(6, Math.round(14 * s)); // вынос иголок наружу
  const M = PAD + REACH + 2;                     // поле вокруг карточки в svg
  const W = Math.round(wr.width + 2 * M);
  const H = Math.round(wr.height + 2 * M);

  svg.style.left = -M + 'px';
  svg.style.top = -M + 'px';
  svg.style.width = W + 'px';  // svg — заменённый элемент: размеры задаём явно
  svg.style.height = H + 'px';
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);

  const NS = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs) => {
    const el = document.createElementNS(NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    return el;
  };

  // Контур веточки — скруглённый прямоугольник вокруг карточки
  // (обход по часовой: сверху слева направо, потом вниз, слева направо…)
  const x0 = M - PAD, y0 = M - PAD;
  const x1 = M + wr.width + PAD, y1 = M + wr.height + PAD;
  const R = 14 + PAD;
  const contour = 'M' + (x0 + R) + ' ' + y0 +
    ' H' + (x1 - R) + ' A' + R + ' ' + R + ' 0 0 1 ' + x1 + ' ' + (y0 + R) +
    ' V' + (y1 - R) + ' A' + R + ' ' + R + ' 0 0 1 ' + (x1 - R) + ' ' + y1 +
    ' H' + (x0 + R) + ' A' + R + ' ' + R + ' 0 0 1 ' + x0 + ' ' + (y1 - R) +
    ' V' + (y0 + R) + ' A' + R + ' ' + R + ' 0 0 1 ' + (x0 + R) + ' ' + y0 + ' Z';

  // Временный path — отсчитываем точки и направления вдоль контура
  const meas = mk('path', { d: contour });
  svg.appendChild(meas);
  const total = meas.getTotalLength();

  const under = mk('g', {}); // иглы ПОД лентой
  const over = mk('g', {});  // иглы ПОВЕРХ ленты
  const step = Math.max(5.5, 8 * s);
  const needleLen = REACH * 0.92;
  const needleW = (1.7 + 0.9 * s).toFixed(1);
  const A = 50 * Math.PI / 180; // угол иглы к нормали
  const ca = Math.cos(A), sa = Math.sin(A);
  let i = 0;
  for (let dist = 0; dist < total; dist += step, i++) {
    const p = meas.getPointAtLength(dist);
    const q = meas.getPointAtLength(Math.min(total, dist + 1));
    let tx = q.x - p.x, ty = q.y - p.y;
    const m = Math.hypot(tx, ty) || 1;
    tx /= m; ty /= m;
    const nx = ty, ny = -tx; // наружная нормаль (для обхода по часовой)
    // две иглы наружу под ±50° к нормали, длина с детерминированным разбросом
    const len = needleLen * (0.82 + 0.36 * (((i * 37) % 10) / 10));
    const ax = nx * ca - ny * sa, ay = nx * sa + ny * ca; // нормаль, повёрнутая на +A
    const bx = nx * ca + ny * sa, by = ny * ca - nx * sa; // нормаль, повёрнутая на −A
    const green = i % 2 ? '#35744c' : '#2f6b46';
    const n1 = mk('path', {
      d: 'M' + p.x.toFixed(1) + ' ' + p.y.toFixed(1) +
         ' L' + (p.x + ax * len).toFixed(1) + ' ' + (p.y + ay * len).toFixed(1),
      stroke: green, 'stroke-width': needleW, 'stroke-linecap': 'round',
    });
    const n2 = mk('path', {
      d: 'M' + p.x.toFixed(1) + ' ' + p.y.toFixed(1) +
         ' L' + (p.x + bx * len).toFixed(1) + ' ' + (p.y + by * len).toFixed(1),
      stroke: green, 'stroke-width': needleW, 'stroke-linecap': 'round',
    });
    (i % 2 ? over : under).appendChild(n1);       // диагональное чередование:
    ((i + 1) % 2 ? over : under).appendChild(n2); // лента «плетётся» между иглами
    if (i % 12 === 6) { // ягодки вдоль стебля
      const berry = mk('circle', {
        cx: (p.x + nx * 1.5).toFixed(1), cy: (p.y + ny * 1.5).toFixed(1),
        r: (2 + 1.4 * s).toFixed(1), fill: '#d64545',
      });
      (i % 24 === 6 ? under : over).appendChild(berry);
    }
  }

  // Лента: красная основа + белые «конфетные» штрихи, дрожащий фильтр
  const ribbon = mk('g', { filter: 'url(#ribbonWobble)' });
  ribbon.appendChild(mk('path', { d: contour, 'class': 'ribbon' }));
  ribbon.appendChild(mk('path', { d: contour, 'class': 'ribbon ribbon-stripes' }));

  // Порядок отрисовки: стебель → иглы под лентой → лента → иглы поверх
  svg.textContent = '';
  svg.appendChild(mk('path', {
    d: contour, fill: 'none', stroke: '#2c5e40',
    'stroke-width': (2.6 + 1.2 * s).toFixed(1), 'stroke-linecap': 'round',
  }));
  svg.appendChild(under);
  svg.appendChild(ribbon);
  svg.appendChild(over);
}

// Перестройка гирлянды при изменении размера карточки (окно, переключение
// вкладок) и когда экран входа становится видимым; через requestAnimationFrame,
// чтобы не пересобирать 400+ узлов на каждый кадр перетаскивания окна
let branchFrameQueued = false;
function queueBranchFrame() {
  if (branchFrameQueued) return;
  branchFrameQueued = true;
  requestAnimationFrame(() => { branchFrameQueued = false; buildBranchFrame(); });
}
const branchCard = document.querySelector('.auth-card');
if (branchCard && typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(queueBranchFrame).observe(branchCard);
}
window.addEventListener('resize', queueBranchFrame);

/* ---------- Старт: вход и загрузка состояния ---------- */

async function enterReader(email) {
  authScreen.hidden = true;
  appScreen.hidden = false;
  userEmailEl.textContent = email;
  userEmailEl.title = 'Вы вошли как ' + email;
  renderAvatar(email); // свой аватар у каждого аккаунта (localStorage по email)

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