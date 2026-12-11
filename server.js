'use strict';

// Простой RSS Reader — серверная часть (без npm-зависимостей).
// Запуск: node server.js  ->  http://localhost:3000
//
// GET /                      — интерфейс
// GET /api/feed?url=<ссылка> — загрузить и разобрать RSS/Atom поток
// GET /api/article?url=<ссылка> — текст статьи со страницы (если в фиде description пуст)
// GET /api/preview?url=<ссылка> — превью-картинка поста (og:image) со страницы статьи
// GET /sample.xml            — демо-поток (работает без интернета)

const http = require('http');
const fsp = require('fs/promises');
const path = require('path');
const { parseFeed } = require('./feedParser');
const { extractArticle, extractPreviewImage } = require('./articleExtractor');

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

async function fetchRemoteFeed(target) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(target, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8',
      },
    });
    if (!resp.ok) {
      return { error: 'Сервер потока ответил ошибкой: ' + resp.status + ' ' + (resp.statusText || '') };
    }
    return { xml: await resp.text() };
  } catch (err) {
    if (err.name === 'AbortError') return { error: 'Поток не ответил за ' + FETCH_TIMEOUT_MS / 1000 + ' секунд' };
    return { error: 'Не удалось загрузить поток: ' + err.message };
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
        sendJson(res, 502, { error: result.error });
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
    return { html: await resp.text() };
  } catch (err) {
    if (err.name === 'AbortError') {
      return { error: 'Страница не ответила за ' + FETCH_TIMEOUT_MS / 1000 + ' секунд' };
    }
    return { error: 'Не удалось загрузить страницу: ' + err.message };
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
    sendJson(res, 502, { error: page.error });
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
    sendJson(res, 502, { error: page.error });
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
