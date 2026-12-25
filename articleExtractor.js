'use strict';

// Извлечение текста статьи из HTML-страницы, когда фид передаёт только заголовок.
// extractArticle(html, baseUrl) -> { content: string|null, excerpt: string|null, image: string|null }

// Зависимости: в Node — require, в браузере (Android APK) — глобал из feedParser.js
const parserApi = (typeof module !== 'undefined' && module.exports) ? require('./feedParser') : window.RSSParser;
// var, а не const: в браузере эти имена уже заняты глобальными функциями из
// feedParser.js, и лексическое объявление упало бы с SyntaxError «уже объявлен»
var { stripHtml, decodeEntities, makeExcerpt, stripPromo } = parserApi;

// Где искать тело статьи: id/itemprop/class типовых CMS и наконец <article>
const CONTAINER_PATTERNS = [
  /<[a-z][\w-]*[^>]*\bid\s*=\s*["'][^"']*articlebody[^"']*["'][^>]*>/i,
  /<[a-z][\w-]*[^>]*\bitemprop\s*=\s*["']articleBody["'][^>]*>/i,
  /<[a-z][\w-]*[^>]*\bclass\s*=\s*["'][^"']*(?:topic-body__content|article-formatted-body|post-content|entry-content|article-content|article-body|post-body|entry-body|article__body|post__body|td-post-content|story-body|field-item|messagebody|post-text|article_text|entry-text|article-text)[^"']*["'][^>]*>/i,
  /<article\b[^>]*>/i,
];

function stripJunk(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<form[\s\S]*?<\/form>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '');
}

// Внутреннее HTML-содержимое тега, начинающегося с позиции start
// (считаем вложенные теги того же имени до парного закрывающего)
function extractBalanced(html, start) {
  const nameM = html.slice(start, start + 40).match(/^<([a-z][\w:-]*)/i);
  if (!nameM) return null;
  const name = nameM[1];
  const tagEnd = html.indexOf('>', start);
  if (tagEnd === -1) return null;
  const re = new RegExp('</?' + name + '\\b[^>]*>', 'gi');
  re.lastIndex = tagEnd + 1;
  let depth = 1;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[0][1] === '/') {
      if (--depth === 0) return html.slice(tagEnd + 1, m.index);
    } else if (m[0][m[0].length - 2] !== '/') {
      depth++;
    }
  }
  return null;
}

// Делаем все src/href абсолютными — иначе относительные ссылки
// сломаются при показе на нашем localhost
function absolutizeUrls(html, baseUrl) {
  return html.replace(/\b(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (m, attr, dq, sq, uq) => {
    const url = dq ?? sq ?? uq;
    if (!url || /^(#|data:|javascript:|mailto:|tel:)/i.test(url)) return m;
    try {
      return attr + '="' + new URL(url, baseUrl).href + '"';
    } catch {
      return m;
    }
  });
}

function sanitizeHtml(html) {
  return html
    .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi, '$1="#"');
}

function clean(inner, baseUrl) {
  return sanitizeHtml(absolutizeUrls(stripJunk(inner), baseUrl)).trim();
}

function findBodyContainer(html) {
  for (const re of CONTAINER_PATTERNS) {
    const m = html.match(re);
    if (!m) continue;
    const inner = extractBalanced(html, m.index);
    if (inner && stripHtml(inner).length >= 120) return inner;
  }
  return null;
}

// Запасной вариант: все достаточно длинные <p> через один
function fallbackParagraphs(html) {
  const doc = stripJunk(html);
  const out = [];
  const re = /<p\b[^>]*>[\s\S]*?<\/p\s*>/gi;
  let m;
  while ((m = re.exec(doc)) !== null) {
    if (stripHtml(m[0]).length >= 40) {
      out.push(m[0]);
      if (out.length >= 60) break;
    }
  }
  return out.length ? out.join('\n') : null;
}

// content тега <meta> по name/property (в любом порядке атрибутов)
function metaValue(html, key) {
  const pat = '(?:"' + key + '"|\'' + key + '\')';
  const patterns = [
    new RegExp('<meta[^>]*\\b(?:name|property)\\s*=\\s*' + pat + '[^>]*\\bcontent\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i'),
    new RegExp('<meta[^>]*\\bcontent\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')[^>]*\\b(?:name|property)\\s*=\\s*' + pat, 'i'),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) {
      const text = decodeEntities((m[1] ?? m[2] ?? '').trim());
      if (text) return text;
    }
  }
  return null;
}

// meta description / og:description как последний страховочный вариант
function metaDescription(html) {
  return metaValue(html, 'og:description') ?? metaValue(html, 'description');
}

/**
 * Превью-картинка поста: og:image или twitter:image со страницы статьи.
 * Нужна для фидов, где в постах нет изображений (например, Hacker News).
 */
function extractPreviewImage(html, baseUrl) {
  if (typeof html !== 'string' || !html.trim()) return null;
  const img = metaValue(html, 'og:image') ?? metaValue(html, 'twitter:image');
  if (!img) return null;
  if (!/^https?:\/\//i.test(img)) {
    try { return new URL(img, baseUrl).href; } catch { return null; }
  }
  return img;
}

function extractArticle(html, baseUrl) {
  if (typeof html !== 'string' || !html.trim()) {
    return { content: null, excerpt: null, image: null };
  }

  const image = extractPreviewImage(html, baseUrl);

  let inner = findBodyContainer(html);
  if (!inner) inner = fallbackParagraphs(html);

  if (inner) {
    const content = clean(inner, baseUrl);
    const text = stripHtml(content);
    if (text.length >= 120) {
      return { content, excerpt: makeExcerpt(text), image };
    }
  }

  const desc = metaDescription(html);
  // Из описания страницы выкидываем рекламные вставки (utm-промо, ERID,
  // «Реклама. Рекламодатель …») — иначе они попадают в превью поста целиком
  if (desc) return { content: null, excerpt: stripPromo(desc) || null, image };

  return { content: null, excerpt: null, image };
}

// Экспорт: Node (server.js) и браузер (Android APK — файл подключён через <script>)
const ARTICLE_API = { extractArticle, extractPreviewImage };
if (typeof module !== 'undefined' && module.exports) module.exports = ARTICLE_API;
if (typeof window !== 'undefined') window.RSSArticle = ARTICLE_API;
