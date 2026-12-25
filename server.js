'use strict';

// Простой RSS Reader — серверная часть (без npm-зависимостей).
// Запуск: node server.js  ->  http://localhost:3000
//
// GET /                      — интерфейс
// GET /api/feed?url=<ссылка> — загрузить и разобрать RSS/Atom поток
// GET /api/article?url=<ссылка> — текст статьи со страницы (если в фиде description пуст)
// GET /api/preview?url=<ссылка> — превью-картинка поста (og:image) со страницы статьи
// GET /api/img?url=<ссылка>  — прокси картинок статей (некоторые CDN блокируют их по регионам)
// GET /api/favicon?url=<ссылка> — родная иконка сайта для столбика источников
// GET /sample.xml            — демо-поток (работает без интернета)

const http = require('http');
const fsp = require('fs/promises');
const path = require('path');
const { parseFeed } = require('./feedParser');
const { extractArticle, extractPreviewImage } = require('./articleExtractor');
const { isLiveJournalUrl, fetchViaRss2Json, fetchViaAllOrigins } = require('./ljFallback');
const { readResponseText } = require('./decodeResponse');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
// Файлы парсеров лежат в корне проекта; они нужны и фронтенду (Android APK разбирает потоки в приложении)
const ROOT_JS_FILES = new Set(['feedParser.js', 'articleExtractor.js']);

const CACHE_TTL_MS = 5 * 60 * 1000;      // кэш чужих потоков на 5 минут
const FETCH_TIMEOUT_MS = 15 * 1000;     // таймаут запроса к потоку
const MAX_POSTS = 100;                  // максимум постов в ответе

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
/** url -> { result: { content, excerpt, image }, fetchedAt } — кэш статей */
const articleCache = new Map();
/** url -> { result: { image }, fetchedAt } — кэш превью-картинок */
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

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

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
 * что некоторые сайты блокируют доступ с IP пользователя/сервера: соединение
 * не устанавливается и падает по connect-timeout (~10 c).
 */
function describeFetchError(err) {
  const cause = err && err.cause;
  const code = (cause && cause.code) || '';
  const msg = (cause && cause.message) || '';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'ETIMEDOUT') {
    return 'поток не отвечает — возможно, источник блокирует доступ';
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
          return { error: 'Источник защищён Cloudflare от ботов — доступ временно заблокирован. Приложение повторит попытку при следующем обновлении.' };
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
    // LiveJournal блокирует IP серверов и домашних провайдеров: перед тем
    // как сдаваться, пробуем запасные пути — rss2json (вычитывает LJ сам и
    // отдаёт тот же RSS в JSON) и прокси AllOrigins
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
        // 422, а не 502: ошибки загрузки отдаём 4xx — тогда их JSON-тела
        // доходят до клиента как есть (5xx прокси/CDN иногда подменяют)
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
    if (err.name === 'AbortError') {
      return { error: 'Страница не ответила за ' + FETCH_TIMEOUT_MS / 1000 + ' секунд' };
    }
    return { error: 'Не удалось загрузить страницу: ' + describeFetchError(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Загружает HTML-страницу статьи и достаёт из неё текст.
  * Нужно для фидов (например, lenta.ru), где description пустой
  * и в потоке только заголовок + ссылка.
  */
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

/**
 * Превью-картинка поста: тянет страницу статьи и достаёт из неё
 * og:image / twitter:image. Нужно для фидов, где в постах нет
 * изображений вовсе (например, Hacker News).
 */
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
 * её байты, браузер видит только свой сервер.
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
    'Cache-Control': 'public, max-age=86400',
  });
  res.end(method === 'HEAD' ? undefined : buf);
}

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
  const isRootJs = ROOT_JS_FILES.has(clean); // разрешённые файлы из корня проекта
  const filePath = isRootJs ? path.resolve(__dirname, clean) : path.resolve(PUBLIC_DIR, clean);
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
    'Cache-Control': 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  res.on('finish', () => {
    console.log(req.method + ' ' + req.url + ' -> ' + res.statusCode + ' (' + (Date.now() - started) + ' ms)');
  });
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Метод не поддерживается' });
      return;
    }
    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    if (url.pathname === '/api/feed') {
      await handleFeedApi(req, res, url);
    } else if (url.pathname === '/api/article') {
      await handleArticleApi(req, res, url);
    } else if (url.pathname === '/api/preview') {
      await handlePreviewApi(req, res, url);
    } else if (url.pathname === '/api/img') {
      await handleImgApi(req, res, url);
    } else if (url.pathname === '/api/favicon') {
      await handleFaviconApi(req, res, url);
    } else {
      await serveStatic(req, res, url.pathname);
    }
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log('RSS Reader запущен: http://' + HOST + ':' + PORT);
});
