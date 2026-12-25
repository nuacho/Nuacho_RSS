'use strict';

// Разбор RSS 2.0 / RSS 1.0 (RDF) / Atom без внешних зависимостей.
// parseFeed(xml, baseUrl) -> { feed: {title, link, description}, posts: [...] }

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: '\u00a0', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
  hellip: '\u2026', mdash: '\u2014', ndash: '\u2013',
  laquo: '\u00ab', raquo: '\u00bb',
};

function decodeEntities(text) {
  if (!text) return '';
  return text.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const hex = e[1] === 'x' || e[1] === 'X';
      const code = parseInt(hex ? e.slice(2) : e.slice(1), hex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return m; }
      }
      return m;
    }
    const named = NAMED_ENTITIES[e.toLowerCase()];
    return named !== undefined ? named : m;
  });
}

function stripCdata(v) {
  const t = v.trim();
  const m = t.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return m ? m[1] : t;
}

function stripHtml(html) {
  if (!html) return '';
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

// Первый тег вида <tag attrs>...</tag> -> текст без CDATA, с декодом сущностей
function tagText(block, tag) {
  const re = new RegExp('<' + tag + '(?:\\s[^<>]*?)?>([\\s\\S]*?)</' + tag + '\\s*>', 'i');
  const m = block.match(re);
  return m ? decodeEntities(stripCdata(m[1])) : null;
}

function extractBlocks(xml, tag) {
  const re = new RegExp('<' + tag + '(?:\\s[^<>]*?)?>([\\s\\S]*?)</' + tag + '\\s*>', 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

function resolveUrl(url, base) {
  if (!base) return url;
  try { return new URL(url, base).href; } catch { return url; }
}

function extractLink(block, base) {
  // Atom: <link href="..." rel="alternate"/>
  const re = /<link\s+([^>]*?)\/?\s*>/gi;
  let m, first = null;
  while ((m = re.exec(block)) !== null) {
    const attrs = m[1];
    const href = attrs.match(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!href) continue;
    const url = decodeEntities(href[1] ?? href[2] ?? href[3] ?? '');
    if (!url) continue;
    const relM = attrs.match(/rel\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const rel = relM ? relM[1].toLowerCase() : '';
    if (rel === '' || rel === 'alternate') return resolveUrl(url, base);
    if (first === null) first = url;
  }
  // RSS: <link>https://...</link>
  const text = tagText(block, 'link');
  if (text && /^[a-z][a-z0-9+.-]*:/i.test(text.trim())) return resolveUrl(text.trim(), base);
  return first ? resolveUrl(first, base) : null;
}

function extractDate(block) {
  const raw = tagText(block, 'pubDate') ?? tagText(block, 'dc:date')
    ?? tagText(block, 'published') ?? tagText(block, 'updated') ?? tagText(block, 'date');
  if (!raw) return { date: null, ts: null };
  const ts = Date.parse(raw);
  return { date: raw.trim(), ts: Number.isNaN(ts) ? null : ts };
}

function extractAuthor(block) {
  const dc = tagText(block, 'dc:creator') ?? tagText(block, 'creator');
  if (dc) return stripHtml(dc);
  const author = tagText(block, 'author');
  if (!author) return null;
  const name = tagText(author, 'name');
  return stripHtml(name || author) || null;
}

function extractContent(block) {
  // media:description — описания видео (YouTube-фиды отдают только его);
  // без него такие посты приходят пустыми и UI подставляет metaDescription
  // со страницы вместе с рекламными вставками канала.
  for (const tag of ['content:encoded', 'content', 'media:description', 'description', 'summary']) {
    const v = tagText(block, tag);
    if (v && v.trim()) return v.trim();
  }
  return '';
}

const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)(\?|#|$)/i;

/** Значение атрибута name="..." из строки атрибутов тега.
 *  Граница слева (?<![\w-]) — чтобы не путать src с data-src, url с original-url и т.п. */
function attrValue(attrs, name) {
  const m = attrs.match(new RegExp('(?<![\\w-])' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i'));
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

/* ---------- Обложки видео ---------- */

// ID видео YouTube: 11 символов [A-Za-z0-9_-]
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** ID видео YouTube из типовых ссылок: watch?v=, youtu.be/, /shorts/, /embed/, /live/, /v/.
 *  Принимает и протоколотносительные ссылки вида //www.youtube.com/embed/... */
function youtubeIdFromUrl(url) {
  if (!url) return null;
  let u;
  try { u = new URL(/^\/\//.test(url) ? 'https:' + url : url); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1).split('/')[0];
    return YT_ID_RE.test(id) ? id : null;
  }
  if (!/^(?:youtube|youtube-nocookie)\.com$/.test(host)) return null;
  const v = u.searchParams.get('v');
  if (v && YT_ID_RE.test(v)) return v;
  const seg = u.pathname.split('/').filter(Boolean);
  const i = seg.findIndex((s) => /^(?:embed|shorts|live|v)$/i.test(s));
  if (i !== -1 && seg[i + 1] && YT_ID_RE.test(seg[i + 1])) return seg[i + 1];
  return null;
}

/** Обложка видео: для YouTube — миниатюра i.ytimg.com, доступная для любого видео.
 *  Возвращает null, если ссылка не на видео (Vimeo и прочие отдают og:image сами). */
function videoCover(url) {
  const id = youtubeIdFromUrl(url);
  return id ? 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg' : null;
}

/**
 * Первое изображение поста: <enclosure type="image/...">,
 * <media:content>/<media:thumbnail>, первый <img src> или <video poster> в теле.
 * Если картинок нет совсем — обложка видео (media:thumbnail или YouTube-эмбед).
 */
function extractImage(block, base, link) {
  let m;
  // 1) RSS enclosure
  const encRe = /<enclosure\s+([^>]*?)\/?\s*>/gi;
  while ((m = encRe.exec(block)) !== null) {
    const url = attrValue(m[1], 'url');
    if (!url) continue;
    const type = (attrValue(m[1], 'type') || '').toLowerCase();
    if (type.startsWith('image/') || (!type && IMG_EXT_RE.test(url))) return resolveUrl(url, base);
  }
  // 2) media:content / media:thumbnail
  for (const tag of ['media:content', 'media:thumbnail']) {
    const re = new RegExp('<' + tag + '\\s+([^>]*?)\\/?\\s*>', 'gi');
    while ((m = re.exec(block)) !== null) {
      const url = attrValue(m[1], 'url');
      if (!url) continue;
      const type = (attrValue(m[1], 'type') || '').toLowerCase();
      const medium = (attrValue(m[1], 'medium') || '').toLowerCase();
      if (type.startsWith('image/') || medium === 'image' || IMG_EXT_RE.test(url)) return resolveUrl(url, base);
    }
  }
  // 3) первый <img> в теле поста (src, либо data-src у ленивых картинок)
  const imgRe = /<img\b[^>]*>/gi;
  const content = extractContent(block);
  while ((m = imgRe.exec(content)) !== null) {
    let src = attrValue(m[0], 'src');
    if (!src || src.startsWith('data:')) src = attrValue(m[0], 'data-src');
    if (src && !src.startsWith('data:')) return resolveUrl(src, base);
  }
  // 3.5) <video poster="..."> — картинка-превью собственного видео
  const videoRe = /<video\b[^>]*>/gi;
  while ((m = videoRe.exec(content)) !== null) {
    const poster = attrValue(m[0], 'poster');
    if (poster && !poster.startsWith('data:')) return resolveUrl(poster, base);
  }
  // 4) <image><url>...</url></image> внутри поста (встречается в отдельных фиды)
  const imageTag = block.match(/<image(?:\s[^<>]*?)?>([\s\S]*?)<\/image\s*>/i);
  if (imageTag) {
    const u = tagText(imageTag[1], 'url');
    if (u && /^[a-z][a-z0-9+.-]*:/i.test(u.trim())) return resolveUrl(u.trim(), base);
  }
  // 5) картинок нет — <media:thumbnail> с любыми атрибутами: обложка видео из самого фида
  const thumbRe = /<media:thumbnail\s+([^>]*?)\/?\s*>/gi;
  while ((m = thumbRe.exec(block)) !== null) {
    const url = attrValue(m[1], 'url');
    if (url) return resolveUrl(url, base);
  }
  // 6) обложка видео YouTube: ссылка поста или видео-эмбед в теле поста.
  //    Скан по декодированному телу (не по сырому XML) — ссылки в атрибутах не
  //    «липнут» к остаткам сущностей; протоколотносительные ссылки вида
  //    //www.youtube.com/embed/... (как на exler.es) тоже распознаются.
  const cover = videoCover(link);
  if (cover) return cover;
  const urlRe = /(?:https?:)?\/\/[^\s"'<>]+/gi;
  while ((m = urlRe.exec(content)) !== null) {
    const c = videoCover(m[0]);
    if (c) return c;
  }
  return null;
}

function makeExcerpt(text, max = 400) {
  if (!text) return '';
  if (text.length <= max) return text;
  return text.slice(0, max).replace(/\s+\S*$/, '') + '…';
}

/* ---------- Отсечение рекламных вставок ---------- */

// Признаки рекламного сегмента: UTM-ссылка, ERID-метка рекламодателя
// (требуется законом о рекламе) или явные маркеры «Реклама. Рекламодатель …
// ИНН …» / «на правах рекламы». Так помечены интеграции YouTube-каналов
// (например, autospot.ru в «АвтоТРЕНДАХ»): промо-абзац с utm-параметрами,
// текст поста и блок «Реклама. Рекламодатель … ERID: …» разделены пустыми
// строками, и выкидываем мы ровно промо- и маркировочный абзацы.
const PROMO_MARKERS = [
  /utm_(?:source|medium|campaign|term|content)\s*=/i,
  /\bERID\s*[:=]/i,
  /рекламодател/i,
  /правах\s+реклам/i,
  /ИНН\s*\d{6,12}/,
];

// Границы сегментов: закрытие блочных тегов, <br> и пустые строки (текст
// без HTML, например media:description, разделён переводами строк).
// Захватывающие скобки обязательны: split с такой группой кладёт сами
// разделители в результат, и цикл ниже склеивает сегменты обратно без разрывов.
const SEGMENT_SPLIT_RE = /(<\/(?:p|div|li|tr|h[1-6]|blockquote|table)>|<br\s*\/?>|\n\s*\n)/i;

/** Убирает из контента рекламные сегменты (см. PROMO_MARKERS).
 *  Разделители сохраняются, поэтому HTML-структура остальных абзацев не рвётся. */
function stripPromo(html) {
  if (!html || !html.trim()) return html;
  // Быстрый путь: не отрезаем, если рекламных признаков нет вовсе
  if (!PROMO_MARKERS.some((re) => re.test(html))) return html;
  const parts = html.split(SEGMENT_SPLIT_RE);
  // split с одной группой чередует: [сегмент, разделитель, сегмент, …]
  let out = '';
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i];
    if (PROMO_MARKERS.some((re) => re.test(seg))) continue; // рекламный сегмент — выбрасываем
    out += seg;
    if (i + 1 < parts.length) out += parts[i + 1]; // разделитель жив, пока жив хотя бы один сегмент
  }
  return out.trim();
}

function parseFeed(xml, baseUrl) {
  if (typeof xml !== 'string' || !xml.trim()) throw new Error('пустой ответ');

  // Блоки постов: <item> (RSS) или <entry> (Atom)
  let blocks = extractBlocks(xml, 'item');
  if (blocks.length === 0) blocks = extractBlocks(xml, 'entry');

  // Метаданные канала: ищем внутри <channel>, иначе берём начало документа
  const ch = xml.match(/<channel(?:\s[^<>]*?)?>([\s\S]*?)<\/channel\s*>/i);
  const meta = ch ? ch[1] : xml;
  let feedTitle = tagText(meta, 'title');
  const feedDescription = tagText(meta, 'description') ?? tagText(meta, 'subtitle');
  const feedLink = extractLink(meta, baseUrl);

  const posts = blocks.map((block, i) => {
    const rawTitle = tagText(block, 'title');
    const title = rawTitle ? stripHtml(rawTitle) : null;
    let link = extractLink(block, baseUrl);
    if (!link && !ch) link = tagText(block, 'id'); // Atom: <id> как запасной вариант
    if (link) link = resolveUrl(link, baseUrl);
    const content = stripPromo(extractContent(block));
    const { date, ts } = extractDate(block);
    return {
      title: title || (link ? link : '(без названия #' + (i + 1) + ')'),
      link: link || null,
      image: extractImage(block, baseUrl, link),
      date, ts,
      author: extractAuthor(block),
      excerpt: makeExcerpt(stripHtml(content)),
      content: content.length > 30000 ? content.slice(0, 30000) + '…' : content,
    };
  });

  // Сортировка: свежие сверху, посты без даты — в конец
  posts
    .map((p, i) => ({ p, i }))
    .sort((a, b) => {
      if (a.p.ts === null && b.p.ts === null) return a.i - b.i;
      if (a.p.ts === null) return 1;
      if (b.p.ts === null) return -1;
      return b.p.ts - a.p.ts || a.i - b.i;
    })
    .forEach((x, idx) => { posts[idx] = x.p; });

  if (!feedTitle && posts.length) feedTitle = posts[0].title;

  return {
    feed: {
      title: feedTitle || baseUrl || 'Без названия',
      link: feedLink || null,
      description: feedDescription ? stripHtml(feedDescription) : null,
    },
    posts,
  };
}

// Экспорт: Node (server.js) и браузер (Android APK — файл подключён через <script>)
const PARSER_API = { parseFeed, decodeEntities, stripHtml, makeExcerpt, stripPromo, videoCover, youtubeIdFromUrl };
if (typeof module !== 'undefined' && module.exports) module.exports = PARSER_API;
if (typeof window !== 'undefined') window.RSSParser = PARSER_API;
