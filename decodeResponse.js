'use strict';

// Декодирование текстовых HTTP-ответов с учётом заявленной кодировки.
//
// Встроенный resp.text() в Node ВСЕГДА декодирует как UTF-8 и игнорирует
// параметр charset= в заголовке Content-Type. Из-за этого русскоязычные
// фиды в legacy-кодировках ломались: comss.ru отдаёт windows-1251, и
// кириллица превращалась в «кракозябры» (Ôðèêîëþáðû / ???).
//
// Решение: читаем тело ответа байтами и декодируем через TextDecoder —
// в Node (>= 13, полная ICU) доступны и legacy-кодировки: windows-1251,
// koi8-r, iso-8859-5 и т.д. Кодировка определяется в таком приоритете:
//   1. BOM (UTF-8 / UTF-16 / UTF-32);
//   2. XML-пролог <?xml ... encoding="..."> — для XML он приоритетнее
//      заголовка Content-Type;
//   3. charset из заголовка Content-Type;
//   4. <meta charset> из начала HTML-страницы;
//   5. UTF-8 по умолчанию.
// Если заявленная кодировка TextDecoder не поддерживает, пробуем
// следующего кандидата; первой «чистой» декодировкой (без символов
// замены U+FFFD) считаем верную.

// Псевдонимы кодировок, которые TextDecoder не принимает напрямую
const CHARSET_ALIASES = {
  'cp1251': 'windows-1251',
  'win1251': 'windows-1251',
  'win-1251': 'windows-1251',
  '1251': 'windows-1251',
  'ms1251': 'windows-1251',
  'x-cp1251': 'windows-1251',
  'koi': 'koi8-r',
  'koi-ru': 'koi8-r',
  'koi8': 'koi8-r',
  'koi8-ru': 'koi8-r',
};

/** BOM в начале файла -> имя кодировки (или null) */
function detectBom(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'utf-8';
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xfe && buf[3] === 0xff) return 'utf-32be';
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0x00 && buf[3] === 0x00) return 'utf-32le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le';
  return null;
}

// XML-пролог: <?xml version='1.0' encoding='windows-1251'?>.
// Смотрим начало документа в latin1 — это безопасно: объявление кодировки
// состоит из ASCII-символов, а их байты одинаковы в utf-8, windows-1251,
// koi8-r и других однобайтовых кодировках.
function detectPrologCharset(buf) {
  const head = buf.slice(0, 512).toString('latin1');
  if (!/^\s*<\?xml/i.test(head)) return null;
  const m = head.match(/<\?xml[^>]*?\bencoding\s*=\s*["']([a-zA-Z0-9_.,:-]+)["']/i);
  return m ? m[1] : null;
}

/** charset из заголовка Content-Type (или null) */
function detectHeaderCharset(contentType) {
  if (!contentType) return null;
  const m = /(?:^|[;\s])\s*charset\s*=\s*"?([^";,\s]+)"?/i.exec(contentType);
  return m ? m[1] : null;
}

// <meta charset="windows-1251"> или
// <meta http-equiv="Content-Type" content="text/html; charset=windows-1251">
function detectMetaCharset(buf) {
  const head = buf.slice(0, 4096).toString('latin1');
  const m = /<meta[^>]*\bcharset\s*=\s*["']?\s*([a-zA-Z0-9_.,:-]+)/i.exec(head)
    || /<meta[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*\bcharset\s*=\s*["']?\s*([a-zA-Z0-9_.,:-]+)/i.exec(head);
  return m ? m[1] : null;
}

/** TextDecoder по метке кодировки; учитывает псевдонимы; null — если не поддерживается */
function makeDecoder(label) {
  let name = String(label || '').trim().toLowerCase();
  if (!name) return null;
  const seen = new Set();
  while (name && !seen.has(name)) {
    seen.add(name);
    try {
      return new TextDecoder(name);
    } catch {
      name = CHARSET_ALIASES[name] || '';
    }
  }
  return null;
}

/**
 * Декодирует тело ответа (Buffer) с учётом заявленной кодировки.
 * contentType — значение заголовка Content-Type (или null/undefined).
 */
function decodeBody(buf, contentType) {
  const candidates = [];
  const push = (enc) => { if (enc && !candidates.includes(enc)) candidates.push(enc); };
  push(detectBom(buf));
  push(detectPrologCharset(buf));
  push(detectHeaderCharset(contentType));
  push(detectMetaCharset(buf));
  push('utf-8');

  let fallback = null;
  for (const enc of candidates) {
    const decoder = makeDecoder(enc);
    if (!decoder) continue;
    const text = decoder.decode(buf);
    if (fallback === null) fallback = text;
    // Декодирование без символов замены — почти наверняка верная кодировка
    if (!text.includes('\uFFFD')) return text;
  }
  return fallback !== null ? fallback : '';
}

/** Читает тело ответа как текст с корректной кодировкой (замена resp.text()) */
async function readResponseText(resp) {
  const buf = Buffer.from(await resp.arrayBuffer());
  return decodeBody(buf, resp.headers.get('content-type'));
}

module.exports = { decodeBody, readResponseText };