'use strict';

// Запасной путь для фидов LiveJournal. Rambler/LJ молча сбрасывает TCP-
// соединения с IP дата-центров (сервер rss.nuacho.top), а недавно начал
// блокировать и домашних провайдеров: прямой запрос падает по connect-
// timeout (~10 c), хотя сам LJ жив и читается третьими сторонами.
//
// Два запасных пути, по порядку:
//   1. rss2json — вычитывает LJ сам и отдаёт тот же фид в JSON. Без API-
//      ключа жёсткий лимит «новых фидов» на IP (429); с ключом работает.
//      JSON превращаем обратно в RSS XML — дальше обычный parseFeed.
//   2. AllOrigins — публичный прокси, отдаёт оригинальный XML как есть.
//      Срабатывает через раз (сам сервис нестабилен), но лучше, чем никак.
//
// Используется ТОЛЬКО для livejournal-доменов и ТОЛЬКО когда прямой запрос
// уже упал — на остальных источниках и на рабочих прямых путях нет задержки.

const { readResponseText } = require('./decodeResponse');

const RSS2JSON_API = 'https://api.rss2json.com/v1/api.json';
const RSS2JSON_TIMEOUT_MS = 25 * 1000;  // сервис отвечает ~10–12 c, с запасом
const ALLORIGINS_API = 'https://api.allorigins.win/raw?url=';
const ALLORIGINS_TIMEOUT_MS = 40 * 1000; // прокси медленный (тянет фид сам), может висеть
const MAX_ITEMS = 100;                  // как MAX_POSTS на серверах

/** Ссылка на LiveJournal? (livejournal.com / .ru, lj.ru и поддомены) */
function isLiveJournalUrl(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return /(^|\.)(?:livejournal\.(?:com|ru)|lj\.ru)$/.test(h);
  } catch {
    return false;
  }
}

/** Экранирование для текстовых узлов XML */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Секция CDATA: единственная опасная последовательность — ]]> , разбиваем её */
function cdata(s) {
  return '<![CDATA[' + String(s == null ? '' : s).replace(/]]>/g, ']]]]><![CDATA[>') + ']]>';
}

/**
 * rss2json отдаёт pubDate как «YYYY-MM-DD HH:MM:SS» — это стенное время UTC
 * источника (сверено с оригинальным RFC 822-пабдейтом LJ). Date трактует
 * строку без зоны как локальную (на UTC+3 уехал бы на 3 часа), поэтому
 * собираем дату явно через Date.UTC и отдаём канонический RFC 822 GMT.
 */
function toRfc822Utc(pubDate) {
  const m = String(pubDate == null ? '' : pubDate).trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return Number.isNaN(d.getTime()) ? null : d.toUTCString();
}

/** JSON-ответ rss2json -> строка RSS 2.0 (дальше проходит обычный parseFeed) */
function rss2jsonToXml(data) {
  const feed = (data && data.feed) || {};
  const items = Array.isArray(data && data.items) ? data.items : [];
  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">',
    '<channel>',
    '<title>' + esc(feed.title) + '</title>',
  ];
  if (feed.link) parts.push('<link>' + esc(feed.link) + '</link>');
  if (feed.description) parts.push('<description>' + esc(feed.description) + '</description>');
  for (const it of items.slice(0, MAX_ITEMS)) {
    parts.push('<item>');
    parts.push('<title>' + esc(it.title) + '</title>');
    if (it.link) parts.push('<link>' + esc(it.link) + '</link>');
    if (it.guid) parts.push('<guid isPermaLink="true">' + esc(it.guid) + '</guid>');
    const pub = toRfc822Utc(it.pubDate);
    if (pub) parts.push('<pubDate>' + pub + '</pubDate>');
    if (it.author) parts.push('<dc:creator>' + esc(it.author) + '</dc:creator>');
    const body = it.content || it.description || '';
    if (body) parts.push('<description>' + cdata(body) + '</description>');
    if (it.thumbnail) parts.push('<media:thumbnail url="' + esc(it.thumbnail) + '"/>');
    const encUrl = it.enclosure && it.enclosure.link;
    const encType = it.enclosure && it.enclosure.type;
    if (encUrl && (!encType || /^image\//i.test(encType))) {
      parts.push('<enclosure url="' + esc(encUrl) + '" type="' + esc(encType || 'image/jpeg') + '" length="0"/>');
    }
    for (const cat of it.categories || []) {
      if (cat) parts.push('<category>' + esc(cat) + '</category>');
    }
    parts.push('</item>');
  }
  parts.push('</channel>');
  parts.push('</rss>');
  return parts.join('\n');
}

/**
 * Одна попытка вычитать фид LJ через rss2json. apiKey необязателен: с
 * валидным ключом сервис не отдаёт 429 на «новые» фиды с одного IP, но ключ
 * может протухнуть (rss2json отвечает 401 «api_key is not valid or expired»).
 * Возвращает RSS XML или null, если сервис недоступен/ответил ошибкой/отдал
 * не-JSON — тогда вызывающий код пробует следующий запасной путь.
 */
async function tryRss2Json(feedUrl, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RSS2JSON_TIMEOUT_MS);
  try {
    let api = RSS2JSON_API + '?rss_url=' + encodeURIComponent(feedUrl) + '&count=' + MAX_ITEMS;
    if (apiKey) api += '&api_key=' + encodeURIComponent(apiKey);
    const resp = await fetch(api, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || data.status !== 'ok' || !Array.isArray(data.items)) return null;
    return rss2jsonToXml(data);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Вычитывает фид LJ через rss2json. Сначала с ключом (если задан) — он снимает
 * лимит 429 на «новые» фиды. Ключ мог протухнуть (rss2json отвечает 401), поэтому
 * при любой неудаче повторяем запрос БЕЗ ключа: безключевой путь рабочий, так что
 * протухший ключ больше не роняет ЖЖ. Возвращает RSS XML или null — тогда
 * вызывающий код пробует следующий запасной путь (AllOrigins).
 */
async function fetchViaRss2Json(feedUrl, apiKey) {
  if (apiKey) {
    const keyed = await tryRss2Json(feedUrl, apiKey);
    if (keyed) return keyed;
  }
  return tryRss2Json(feedUrl, null);
}

/**
 * Вычитывает фид через публичный прокси AllOrigins — возвращает оригинальный
 * XML источника как есть. Возвращает null, если прокси недоступен, ответил
 * ошибкой или отдал не-XML (страницу ошибки/челленджа).
 */
async function fetchViaAllOrigins(feedUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ALLORIGINS_TIMEOUT_MS);
  try {
    const resp = await fetch(ALLORIGINS_API + encodeURIComponent(feedUrl), {
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!resp.ok) return null;
    const xml = await readResponseText(resp);
    // AllOrigins изредка отдаёт HTML-страницу ошибки/челленджа — в фид такое не годится
    if (!xml || !/<(?:rss|feed|item|entry)[\s>]/i.test(xml)) return null;
    return xml;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { isLiveJournalUrl, rss2jsonToXml, fetchViaRss2Json, fetchViaAllOrigins, toRfc822Utc };