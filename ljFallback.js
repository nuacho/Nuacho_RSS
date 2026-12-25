'use strict';

// Запасной путь для фидов LiveJournal. Rambler/LJ молча сбрасывает TCP-
// соединения с IP дата-центров (сервер rss.nuacho.top): прямой запрос падает
// по connect-timeout (~10 c), хотя сам LJ жив и с домашнего IP работает.
// Единственный стабильно работающий третий путь — публичный rss2json:
// он вычитывает LJ сам и отдаёт тот же фид в JSON. Здесь мы превращаем
// его JSON обратно в RSS XML, дальше его разбирает обычный parseFeed.
//
// Используется ТОЛЬКО для livejournal-доменов и ТОЛЬКО когда прямой запрос
// уже упал — на остальных источниках и на рабочих прямых путях нет задержки.

const RSS2JSON_API = 'https://api.rss2json.com/v1/api.json';
const RSS2JSON_TIMEOUT_MS = 25 * 1000;  // сервис отвечает ~10–12 c, с запасом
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
 * Вычитывает фид LJ через rss2json. Возвращает RSS XML или null,
 * если сервис недоступен/ответил ошибкой/отдал не-JSON — тогда вызывающий
 * код покажет исходную ошибку прямого запроса.
 */
async function fetchViaRss2Json(feedUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RSS2JSON_TIMEOUT_MS);
  try {
    const api = RSS2JSON_API + '?rss_url=' + encodeURIComponent(feedUrl) + '&count=' + MAX_ITEMS;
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

module.exports = { isLiveJournalUrl, rss2jsonToXml, fetchViaRss2Json, toRfc822Utc };