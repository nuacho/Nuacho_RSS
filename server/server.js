'use strict';

// Серверная версия RSS Reader: аккаунты (email + пароль), данные каждого
// пользователя в SQLite, прокси фидов. Без npm-зависимостей.
//
// Запуск: node server/server.js  ->  http://localhost:3001
//
// Публичные маршруты:  GET /, статика, POST /api/auth/register, POST /api/auth/login
// Авторизованные:      GET /api/me, /api/state, /api/feed, /api/article, /api/preview, /api/img,
//                      /api/favicon, POST /api/sources, /api/seen, POST /api/auth/logout,
//                      PATCH /api/sources, DELETE /api/sources, DELETE /api/seen

const http = require('http');
const fsp = require('fs/promises');
const path = require('path');
const { parseFeed } = require('../feedParser');
const { extractArticle, extractPreviewImage } = require('../articleExtractor');
const { isLiveJournalUrl, fetchViaRss2Json, fetchViaAllOrigins } = require('../ljFallback');
const { readResponseText, decodeBody } = require('../decodeResponse');
const db = require('./db');

const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
// Файлы парсеров лежат в корне проекта RSS; отдаём их фронтенду без копий
const ROOT_JS_FILES = new Set(['feedParser.js', 'articleExtractor.js']);

const CACHE_TTL_MS = 5 * 60 * 1000;      // кэш чужих потоков на 5 минут
const FETCH_TIMEOUT_MS = 15 * 1000;     // таймаут запроса к потоку
const MAX_POSTS = 100;                  // максимум постов в ответе
const MAX_BODY_BYTES = 64 * 1024;      // лимит тела запроса
const MAX_FEED_XML_BYTES = 8 * 1024 * 1024; // XML фида от клиента: ЖЖ-фиды с HTML легко переваливают 64 КБ
const SESSION_COOKIE = 'rss_sess';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Источники по умолчанию — добавляются новому пользователю при регистрации
const DEFAULT_SOURCES = [
  { url: '/sample.xml', name: 'Демо-поток' },
  { url: 'https://lenta.ru/rss', name: 'Lenta.ru' },
  { url: 'https://habr.com/ru/rss/articles/', name: 'Habr' },
  { url: 'https://news.ycombinator.com/rss', name: 'Hacker News' },
  { url: 'https://xkcd.com/rss.xml', name: 'xkcd' },
];

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 SimpleRSSReader/1.0';

// Бесплатный API-ключ rss2json (необязательно, переменная окружения):
// с ним запасной путь для LJ не упирается в лимит 429 на «новые» фиды
const RSS2JSON_API_KEY = (process.env.RSS2JSON_API_KEY || '').trim();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** url -> { xml, fetchedAt } */
const cache = new Map();
/** url -> { result, fetchedAt } — кэш статей */
const articleCache = new Map();
/** url -> { result, fetchedAt } — кэш превью-картинок */
const previewCache = new Map();
/** url -> { buf, contentType, fetchedAt } — кэш картинок, отданных через /api/img */
const imgCache = new Map();
let imgCacheBytes = 0;

const IMG_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // картинки не меняются — кэшируем на сутки
const IMG_CACHE_MAX_BYTES = 64 * 1024 * 1024; // суммарный лимит кэша, старые записи вытесняются
const IMG_MAX_BYTES = 8 * 1024 * 1024;        // одна картинка не больше 8 МБ
const IMG_FETCH_TIMEOUT_MS = 15 * 1000;

function imgCacheSet(key, entry) {
  imgCache.set(key, entry);
  imgCacheBytes += entry.buf.length;
  while (imgCacheBytes > IMG_CACHE_MAX_BYTES && imgCache.size > 0) {
    const oldest = imgCache.keys().next().value;
    imgCacheBytes -= imgCache.get(oldest).buf.length;
    imgCache.delete(oldest);
  }
}

// Простейший антибот-лимитер для попыток входа/регистрации: не больше 10
// попыток за 10 минут с одного IP (в памяти; для одного сервера достаточно)
const loginAttempts = new Map(); // ip -> { count, resetAt }
function checkRateLimit(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || now > rec.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return true;
  }
  rec.count++;
  return rec.count <= 10;
}

/* ---------- Вспомогательное ---------- */

function sendJson(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function clientIp(req) {
  // За reverse-прокси на этом же хосте (Caddy за Cloudflare): реальный IP
  // гостья приходит в заголовке CF-Connecting-IP. Доверяем только loopback,
  // чтобы нельзя было подделать заголовок снаружи.
  const remote = req.socket.remoteAddress || '';
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (isLocal) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  }
  return remote || 'unknown';
}

/** Тело запроса как JSON (с лимитом размера) */
function readJsonBody(req, maxBytes) {
  const limit = maxBytes || MAX_BODY_BYTES;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Тело запроса слишком большое'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('Некорректный JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/** Активная сессия по cookie или null */
function sessionFromReq(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  return token ? db.getSession(token) : null;
}

function sessionCookie(req, token, maxAgeSec) {
  // Secure — только когда запрос пришёл по https (признак — заголовок
  // X-Forwarded-Proto от Cloudflare/Caddy); иначе cookie не установится
  // при локальном запуске по http
  const proto = req.headers['x-forwarded-proto'];
  const secure = proto === 'https' ? '; Secure' : '';
  return SESSION_COOKIE + '=' + encodeURIComponent(token) +
    '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSec + secure;
}

/* ---------- Авторизация ---------- */

async function handleRegister(req, res) {
  if (!checkRateLimit(clientIp(req))) {
    sendJson(res, 429, { error: 'Слишком много попыток. Попробуйте через 10 минут.' });
    return;
  }
  const body = await readJsonBody(req);
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!EMAIL_RE.test(email)) {
    sendJson(res, 400, { error: 'Укажите корректный email' });
    return;
  }
  if (password.length < 8) {
    sendJson(res, 400, { error: 'Пароль должен быть не короче 8 символов' });
    return;
  }
  if (db.findUserByEmail(email)) {
    sendJson(res, 409, { error: 'Пользователь с таким email уже зарегистрирован' });
    return;
  }

  const user = db.createUser(email, password);
  for (const s of DEFAULT_SOURCES) db.addSource(user.id, s.url, s.name);
  const token = db.createSession(user.id);
  sendJson(res, 200, { email: user.email }, { 'Set-Cookie': sessionCookie(req, token, db.SESSION_TTL_MS / 1000) });
}

async function handleLogin(req, res) {
  if (!checkRateLimit(clientIp(req))) {
    sendJson(res, 429, { error: 'Слишком много попыток. Попробуйте через 10 минут.' });
    return;
  }
  const body = await readJsonBody(req);
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const user = db.findUserByEmail(email);
  // Одинаковый ответ при неизвестном email и неверном пароле — без утечек
  if (!user || !db.verifyPassword(password, user.salt, user.pass_hash)) {
    sendJson(res, 401, { error: 'Неверный email или пароль' });
    return;
  }
  const token = db.createSession(user.id);
  sendJson(res, 200, { email: user.email }, { 'Set-Cookie': sessionCookie(req, token, db.SESSION_TTL_MS / 1000) });
}

async function handleLogout(req, res) {
  const session = sessionFromReq(req);
  if (session) db.deleteSession(session.token);
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
}

async function handleMe(req, res, session) {
  sendJson(res, 200, { email: session.email });
}

/* ---------- Данные пользователя ---------- */

async function handleGetState(req, res, session) {
  sendJson(res, 200, db.getUserState(session.user_id));
}

async function handleAddSource(req, res, session) {
  const body = await readJsonBody(req);
  const url = String(body.url || '').trim();
  if (!url) {
    sendJson(res, 400, { error: 'Укажите ссылку на поток' });
    return;
  }
  if (!/^(https?:\/\/|\/)/i.test(url)) {
    sendJson(res, 400, { error: 'Ссылка должна начинаться с http(s):// или /' });
    return;
  }
  try {
    db.addSource(session.user_id, url, String(body.name || '').trim(),
      String(body.folder || '').trim());
    sendJson(res, 200, { ok: true });
  } catch (err) {
    if (err.duplicate) sendJson(res, 409, { error: 'Источник с такой ссылкой уже есть' });
    else throw err;
  }
}

async function handleUpdateSource(req, res, session) {
  const body = await readJsonBody(req);
  const oldUrl = String(body.oldUrl || '').trim();
  const newUrl = String(body.url || '').trim();
  const name = String(body.name || '').trim();
  if (!oldUrl || !newUrl) {
    sendJson(res, 400, { error: 'Укажите старую и новую ссылку' });
    return;
  }
  if (!/^(https?:\/\/|\/)/i.test(newUrl)) {
    sendJson(res, 400, { error: 'Ссылка должна начинаться с http(s):// или /' });
    return;
  }
  try {
    const changed = db.updateSource(session.user_id, oldUrl, newUrl, name);
    if (!changed) sendJson(res, 404, { error: 'Источник не найден' });
    else sendJson(res, 200, { ok: true });
  } catch (err) {
    if (err.duplicate) sendJson(res, 409, { error: 'Источник с такой ссылкой уже есть' });
    else throw err;
  }
}

async function handleDeleteSource(req, res, url, session) {
  const target = (url.searchParams.get('url') || '').trim();
  if (!target) {
    sendJson(res, 400, { error: 'Укажите ссылку источника' });
    return;
  }
  db.deleteSource(session.user_id, target);
  sendJson(res, 200, { ok: true });
}

async function handleSetSeen(req, res, session) {
  const body = await readJsonBody(req);
  const url = String(body.url || '').trim();
  if (!url) {
    sendJson(res, 400, { error: 'Укажите ссылку источника' });
    return;
  }
  const links = Array.isArray(body.links) ? body.links.filter((l) => typeof l === 'string') : [];
  db.setSeen(session.user_id, url, links.slice(0, 500));
  sendJson(res, 200, { ok: true });
}

/* ---------- Прокси фидов/статей (как в десктопной версии, но под авторизацией) ---------- */

async function readLocalFeed(rawPath) {
  const filePath = path.resolve(PUBLIC_DIR, rawPath.replace(/^\/+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) return null;
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Понятная причина сетевой ошибки. Node (undici) прячет настоящую причину
 * в err.cause, а само сообщение остаётся общим («fetch failed»). Важно и то,
 * что некоторые сайты (например, LiveJournal) блокируют IP сервера на уровне
 * TCP: соединение не устанавливается и падает по connect-timeout (~10 c).
 */
function describeFetchError(err) {
  const cause = err && err.cause;
  const code = (cause && cause.code) || '';
  const msg = (cause && cause.message) || '';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'ETIMEDOUT') {
    return 'поток не отвечает — возможно, источник блокирует доступ с сервера';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'адрес потока не найден';
  if (code === 'ECONNREFUSED') return 'поток отказал в подключении';
  if (/certificate|ssl|tls/i.test(msg + ' ' + code)) return 'не удалось проверить сертификат потока';
  return msg || (err && err.message) || 'неизвестная ошибка сети';
}

async function fetchRemoteFeed(target) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8',
  };
  try {
    const resp = await fetch(target, {
      signal: controller.signal,
      redirect: 'follow',
      headers,
    });
    if (!resp.ok) {
      // Cloudflare от ботов отвечает 403/503 с JS-челленджем вместо фида —
      // объясняем это человеческим текстом, а не голым статусом
      if (resp.status === 403 || resp.status === 503) {
        let body = '';
        try { body = (await resp.text()).slice(0, 4096); } catch { /* тело не читаем — не страшно */ }
        if (/challenge-platform|just a moment|cf-browser-verification/i.test(body)) {
          return { error: 'Источник защищён Cloudflare от ботов — доступ с сервера временно заблокирован. Приложение повторит попытку при следующем обновлении.' };
        }
      }
      return { error: 'Сервер потока ответил ошибкой: ' + resp.status + ' ' + (resp.statusText || '') };
    }
    // Читаем байты и декодируем с учётом кодировки из пролога/Content-Type:
    // resp.text() всегда декодирует как UTF-8 и ломает фиды в windows-1251
    let xml = await readResponseText(resp);
    // некоторые CDN (например, DDoS-Guard у lifehacker.ru) отдают для URL фида
    // закешированный пустой ответ: 200 и 0 байт. Пустое тело никогда не валидный
    // фид, поэтому один раз повторяем запрос с cache-buster параметром.
    if (!xml.trim()) {
      const retryUrl = new URL(target);
      retryUrl.searchParams.set('_cb', String(Date.now()));
      const retry = await fetch(retryUrl, {
        signal: controller.signal,
        redirect: 'follow',
        headers,
      });
      if (retry.ok) xml = await readResponseText(retry);
    }
    return { xml };
  } catch (err) {
    // LiveJournal блокирует IP серверов и домашних провайдеров (TCP-соединение
    // молча сбрасывается): перед тем как сдаваться, пробуем запасные пути —
    // rss2json (вычитывает LJ сам и отдаёт тот же RSS в JSON) и прокси AllOrigins
    if (isLiveJournalUrl(target.href)) {
      const xml = await fetchViaRss2Json(target.href, RSS2JSON_API_KEY);
      if (xml) return { xml };
      const xmlAu = await fetchViaAllOrigins(target.href);
      if (xmlAu) return { xml: xmlAu };
    }
    if (err.name === 'AbortError') return { error: 'Поток не ответил за ' + FETCH_TIMEOUT_MS / 1000 + ' секунд' };
    return { error: 'Не удалось загрузить поток: ' + describeFetchError(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function handleFeedApi(req, res, url) {
  const raw = (url.searchParams.get('url') || '').trim();
  if (!raw) {
    sendJson(res, 400, { error: 'Укажите ссылку на поток: /api/feed?url=https://example.com/rss' });
    return;
  }

  let xml = null;
  let baseUrl = null;

  if (raw.startsWith('/')) {
    // Локальный файл из public/ (например, /sample.xml)
    xml = await readLocalFeed(raw);
    if (xml === null) {
      sendJson(res, 404, { error: 'Локальный файл не найден: ' + raw });
      return;
    }
  } else {
    let target;
    try {
      target = new URL(raw);
    } catch {
      sendJson(res, 400, { error: 'Некорректная ссылка: ' + raw });
      return;
    }
    if (!/^https?:$/.test(target.protocol)) {
      sendJson(res, 400, { error: 'Поддерживаются только http/https-ссылки' });
      return;
    }

    // Кэш, чтобы не спамить источник при каждом обновлении страницы
    const hit = cache.get(target.href);
    if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
      xml = hit.xml;
    } else {
      const result = await fetchRemoteFeed(target);
      if (result.error) {
        // 422, а не 502: Cloudflare подменяет тело 5xx-ответов своей HTML-страницей,
        // и текст ошибки не доходил до клиента (выглядело как «Сервер вернул не JSON»)
        sendJson(res, 422, { error: result.error });
        return;
      }
      xml = result.xml;
      cache.set(target.href, { xml, fetchedAt: Date.now() });
    }
    baseUrl = target.href;
  }

  let result;
  try {
    result = parseFeed(xml, baseUrl);
  } catch (err) {
    sendJson(res, 422, { error: 'Не удалось разобрать поток: ' + err.message });
    return;
  }
  if (result.posts.length === 0) {
    sendJson(res, 422, { error: 'Поток загружен, но постов в нём не найдено (возможно, это не RSS/Atom)' });
    return;
  }

  const truncated = result.posts.length > MAX_POSTS;
  if (truncated) result.posts = result.posts.slice(0, MAX_POSTS);
  sendJson(res, 200, { ...result, truncated });
}

/**
 * POST /api/feed {url, xml | xmlB64, contentType?} — разбор потока, который
 * клиент загрузил сам. Нужен для LiveJournal: LJ блокирует IP дата-центров
 * (этот VPS) на уровне TCP, поэтому APK тянет XML с телефона (домашний/
 * мобильный IP не в бане) и присылает его сюда — единственная реализация
 * parseFeed и фильтрация рекламы остаются на сервере, формат ответа
 * полностью совпадает с GET /api/feed.
 */
async function handleFeedParseClient(req, res) {
  const body = await readJsonBody(req, MAX_FEED_XML_BYTES);
  const raw = String((body && body.url) || '').trim();
  if (!raw) {
    sendJson(res, 400, { error: 'Укажите ссылку на поток: {url, xml}' });
    return;
  }
  let target;
  try {
    target = new URL(raw);
  } catch {
    sendJson(res, 400, { error: 'Некорректная ссылка: ' + raw });
    return;
  }
  if (!/^https?:$/.test(target.protocol)) {
    sendJson(res, 400, { error: 'Поддерживаются только http/https-ссылки' });
    return;
  }

  // Кэш общий с GET-веткой: телефон не гоняет один и тот же ЖЖ-фид на разбор
  // при каждом обновлении (refreshAllSources идёт по всем источникам)
  const hit = cache.get(target.href);
  const cached = hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS;
  let xml = cached ? hit.xml : null;
  if (!xml) {
    if (body.xmlB64) {
      // Байты как есть: кодировку определит decodeBody (BOM / XML-пролог / Content-Type)
      xml = decodeBody(Buffer.from(String(body.xmlB64), 'base64'), body.contentType || null);
    } else if (typeof body.xml === 'string') {
      xml = body.xml;
    }
  }
  if (!xml) {
    sendJson(res, 400, { error: 'Пустое тело потока: передайте xml или xmlB64' });
    return;
  }

  let result;
  try {
    result = parseFeed(xml, target.href);
  } catch (err) {
    sendJson(res, 422, { error: 'Не удалось разобрать поток: ' + err.message });
    return;
  }
  if (result.posts.length === 0) {
    sendJson(res, 422, { error: 'Поток загружен, но постов в нём не найдено (возможно, это не RSS/Atom)' });
    return;
  }
  if (!cached) cache.set(target.href, { xml, fetchedAt: Date.now() });

  const truncated = result.posts.length > MAX_POSTS;
  if (truncated) result.posts = result.posts.slice(0, MAX_POSTS);
  sendJson(res, 200, { ...result, truncated });
}

/** Загружает HTML-страницу с таймаутом и единой обработкой ошибок */
async function fetchPageHtml(target) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(target.href, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      },
    });
    if (!resp.ok) {
      return { error: 'Страница ответила ошибкой: ' + resp.status + ' ' + (resp.statusText || '') };
    }
    // Та же проблема с кодировкой, что и у фидов: страницы в windows-1251
    // надо декодировать по заявленной кодировке, а не всегда как UTF-8
    return { html: await readResponseText(resp) };
  } catch (err) {
    if (err.name === 'AbortError') return { error: 'Страница не ответила за ' + FETCH_TIMEOUT_MS / 1000 + ' секунд' };
    return { error: 'Не удалось загрузить страницу: ' + describeFetchError(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Достаёт со страницы статьи текст (лид + полный) */
async function handleArticleApi(req, res, url) {
  const raw = (url.searchParams.get('url') || '').trim();
  if (!raw) {
    sendJson(res, 400, { error: 'Укажите ссылку на статью: /api/article?url=https://example.com/news/1' });
    return;
  }

  let target;
  try {
    target = new URL(raw);
  } catch {
    sendJson(res, 400, { error: 'Некорректная ссылка: ' + raw });
    return;
  }
  if (!/^https?:$/.test(target.protocol)) {
    sendJson(res, 400, { error: 'Поддерживаются только http/https-ссылки' });
    return;
  }

  const hit = articleCache.get(target.href);
  if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
    sendJson(res, 200, hit.result);
    return;
  }

  const page = await fetchPageHtml(target);
  if (page.error) {
    sendJson(res, 422, { error: page.error }); // 422, а не 502 — см. handleFeedApi
    return;
  }

  let result;
  try {
    result = extractArticle(page.html, target.href);
  } catch (err) {
    sendJson(res, 422, { error: 'Не удалось разобрать страницу: ' + err.message });
    return;
  }
  articleCache.set(target.href, { result, fetchedAt: Date.now() });
  sendJson(res, 200, result);
}

/** Превью-картинка поста (og:image / twitter:image) со страницы статьи */
async function handlePreviewApi(req, res, url) {
  const raw = (url.searchParams.get('url') || '').trim();
  if (!raw) {
    sendJson(res, 400, { error: 'Укажите ссылку на статью: /api/preview?url=https://example.com/news/1' });
    return;
  }

  let target;
  try {
    target = new URL(raw);
  } catch {
    sendJson(res, 400, { error: 'Некорректная ссылка: ' + raw });
    return;
  }
  if (!/^https?:$/.test(target.protocol)) {
    sendJson(res, 400, { error: 'Поддерживаются только http/https-ссылки' });
    return;
  }

  const hit = previewCache.get(target.href);
  if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
    sendJson(res, 200, hit.result);
    return;
  }

  const page = await fetchPageHtml(target);
  if (page.error) {
    sendJson(res, 422, { error: page.error }); // 422, а не 502 — см. handleFeedApi
    return;
  }

  let image = null;
  try {
    image = extractPreviewImage(page.html, target.href);
  } catch { /* страница без meta-разметки — просто без картинки */ }
  const result = { image };
  previewCache.set(target.href, { result, fetchedAt: Date.now() });
  sendJson(res, 200, result);
}

/**
 * Прокси картинок статей: некоторые CDN (Lifehacker, GeekWire) блокируют
 * загрузку картинок по региону/IP — сервер сам скачивает картинку и отдаёт
 * её байты, браузер видит только свой сервер. Маршрут под сессией (см. роутер).
 */
async function handleImgApi(req, res, url) {
  const raw = (url.searchParams.get('url') || '').trim();
  if (!raw) {
    sendJson(res, 400, { error: 'Укажите ссылку на картинку: /api/img?url=https://example.com/pic.jpg' });
    return;
  }

  let target;
  try {
    target = new URL(raw);
  } catch {
    sendJson(res, 400, { error: 'Некорректная ссылка: ' + raw });
    return;
  }
  if (!/^https?:$/.test(target.protocol)) {
    sendJson(res, 400, { error: 'Поддерживаются только http/https-ссылки' });
    return;
  }

  const hit = imgCache.get(target.href);
  if (hit && Date.now() - hit.fetchedAt < IMG_CACHE_TTL_MS) {
    sendImage(res, hit.contentType, hit.buf, req.method);
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMG_FETCH_TIMEOUT_MS);
  let resp;
  try {
    resp = await fetch(target, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'image/avif,image/webp,image/apng,image/*;q=0.8,*/*;q=0.7',
      },
    });
  } catch (err) {
    sendJson(res, 502, {
      error: err.name === 'AbortError'
        ? 'Картинка не ответила за ' + IMG_FETCH_TIMEOUT_MS / 1000 + ' секунд'
        : 'Не удалось загрузить картинку: ' + err.message,
    });
    return;
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    sendJson(res, 502, { error: 'Сервер картинки ответил ошибкой: ' + resp.status + ' ' + (resp.statusText || '') });
    return;
  }
  const contentType = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    sendJson(res, 415, { error: 'Ссылка ведёт не на картинку: ' + (contentType || 'content-type неизвестен') });
    return;
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > IMG_MAX_BYTES) {
    sendJson(res, 413, { error: 'Картинка слишком большая (больше ' + IMG_MAX_BYTES / 1024 / 1024 + ' МБ)' });
    return;
  }
  imgCacheSet(target.href, { buf, contentType, fetchedAt: Date.now() });
  sendImage(res, contentType, buf, req.method);
}

/**
 * Родные иконки сайтов для столбика источников: /api/favicon?url=<ссылка на фид>.
 * Сервер достаёт хост из ссылки и скачивает иконку через сервис Google
 * (www.google.com/s2/favicons), кэширует байты в imgCache (сутки). Иконки
 * маленькие и публичные — запрос к самому сайту не нужен, сервис уже знает
 * почти про все домены. Не удалось получить — 404/502, фронтенд скрывает
 * картинку (onerror), строка источника остаётся без иконки.
 */
async function handleFaviconApi(req, res, url) {
  const raw = (url.searchParams.get('url') || '').trim();
  if (!raw) {
    sendJson(res, 400, { error: 'Укажите ссылку: /api/favicon?url=https://example.com/rss' });
    return;
  }
  let host = '';
  try { host = new URL(raw).hostname; } catch { /* относительная ссылка (демо-фид) — хоста нет */ }
  if (!host) {
    sendJson(res, 404, { error: 'Иконка есть только для http/https-ссылок: ' + raw });
    return;
  }

  const iconUrl = 'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(host) + '&sz=64';
  const hit = imgCache.get(iconUrl);
  if (hit && Date.now() - hit.fetchedAt < IMG_CACHE_TTL_MS) {
    sendImage(res, hit.contentType, hit.buf, req.method);
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMG_FETCH_TIMEOUT_MS);
  let resp;
  try {
    resp = await fetch(iconUrl, {
      signal: controller.signal,
      redirect: 'follow', // s2/favicons отвечает 301-редиректом на t*.gstatic.com
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'image/avif,image/webp,image/apng,image/*;q=0.8,*/*;q=0.7',
      },
    });
  } catch (err) {
    sendJson(res, 502, {
      error: err.name === 'AbortError'
        ? 'Сервис иконок не ответил за ' + IMG_FETCH_TIMEOUT_MS / 1000 + ' секунд'
        : 'Не удалось загрузить иконку: ' + err.message,
    });
    return;
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    sendJson(res, 404, { error: 'Сервис иконок ответил ошибкой: ' + resp.status + ' ' + (resp.statusText || '') });
    return;
  }
  const contentType = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    sendJson(res, 404, { error: 'Сервис иконок вернул не картинку: ' + (contentType || 'content-type неизвестен') });
    return;
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > IMG_MAX_BYTES) {
    sendJson(res, 413, { error: 'Иконка слишком большая (больше ' + IMG_MAX_BYTES / 1024 / 1024 + ' МБ)' });
    return;
  }
  imgCacheSet(iconUrl, { buf, contentType, fetchedAt: Date.now() });
  sendImage(res, contentType, buf, req.method);
}

function sendImage(res, contentType, buf, method) {
  res.writeHead(200, {
    'Content-Type': contentType || 'application/octet-stream',
    'Content-Length': buf.length,
    // Картинки публичные и неизменные — можно кэшировать и у Cloudflare тоже
    'Cache-Control': 'public, max-age=86400',
  });
  res.end(method === 'HEAD' ? undefined : buf);
}

/* ---------- Статика ---------- */

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { error: 'Некорректный путь' });
    return;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const clean = rel.replace(/^\/+/, '');
  const isRootJs = ROOT_JS_FILES.has(clean); // разрешённые файлы из корня RSS
  const filePath = isRootJs ? path.resolve(__dirname, '..', clean) : path.resolve(PUBLIC_DIR, clean);
  if (!isRootJs && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 403, { error: 'Доступ запрещён' });
    return;
  }
  let data;
  try {
    data = await fsp.readFile(filePath);
  } catch (err) {
    sendJson(res, err.code === 'ENOENT' || err.code === 'EISDIR' ? 404 : 500,
      { error: err.code === 'ENOENT' || err.code === 'EISDIR' ? 'Не найдено: ' + rel : 'Ошибка чтения файла' });
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    // no-store: чтобы Cloudflare не кэшировал css/js на 4 часа —
    // иначе после деплоя пользователи получают старые стили до истечения кэша
    'Cache-Control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

/* ---------- Роутер ---------- */

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  res.on('finish', () => {
    console.log(req.method + ' ' + req.url + ' -> ' + res.statusCode + ' (' + (Date.now() - started) + ' ms)');
  });
  try {
    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    const route = url.pathname;
    const method = req.method;

    // Публичные API-маршруты
    if (route === '/api/auth/register' && method === 'POST') return await handleRegister(req, res);
    if (route === '/api/auth/login' && method === 'POST') return await handleLogin(req, res);

    if (route.startsWith('/api/')) {
      // Всё остальное — только под сессией
      const session = sessionFromReq(req);
      if (!session) {
        sendJson(res, 401, { error: 'Нужно войти' });
        return;
      }
      if (route === '/api/auth/logout' && method === 'POST') return await handleLogout(req, res);
      if (route === '/api/me' && method === 'GET') return await handleMe(req, res, session);
      if (route === '/api/state' && method === 'GET') return await handleGetState(req, res, session);
      if (route === '/api/sources' && method === 'POST') return await handleAddSource(req, res, session);
      if (route === '/api/sources' && method === 'PATCH') return await handleUpdateSource(req, res, session);
      if (route === '/api/sources' && method === 'DELETE') return await handleDeleteSource(req, res, url, session);
      if (route === '/api/seen' && method === 'POST') return await handleSetSeen(req, res, session);
      if (route === '/api/feed' && method === 'GET') return await handleFeedApi(req, res, url);
      // POST /api/feed {url, xml|xmlB64} — разбор фида, загруженного устройством (см. handleFeedParseClient)
      if (route === '/api/feed' && method === 'POST') return await handleFeedParseClient(req, res);
      if (route === '/api/article' && method === 'GET') return await handleArticleApi(req, res, url);
      if (route === '/api/preview' && method === 'GET') return await handlePreviewApi(req, res, url);
      if (route === '/api/img' && method === 'GET') return await handleImgApi(req, res, url);
      if (route === '/api/favicon' && method === 'GET') return await handleFaviconApi(req, res, url);
      sendJson(res, 404, { error: 'Неизвестный маршрут: ' + method + ' ' + route });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Метод не поддерживается' });
      return;
    }
    await serveStatic(req, res, route);
  } catch (err) {
    if (err.status) {
      sendJson(res, err.status, { error: err.message });
    } else {
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      else res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log('RSS Reader (серверная версия) запущен: http://' + HOST + ':' + PORT);
});
