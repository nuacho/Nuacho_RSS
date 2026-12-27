/* Мост между fetch фронтенда и нативным HTTP-клиентом APK.
   Подключается ДО app.js (тег добавляет build.ps1). Внутри APK все запросы
   /api/* уходят через AndroidBridge.apiRequest на native-поток (HttpURLConnection
   к https://rss.nuacho.top с сохранённой сессией) и возвращаются как настоящие
   Response через window.__nativeApiRespond. В обычном браузере моста нет —
   запросы идут как есть, поэтому shim не мешает веб-версии. */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  /* --- Выбор файлов ---
     Внутри APK выбор файла идёт через нативный мост (AndroidBridge.pickFile):
     на части версий Android WebView программный .click() по скрытому (атрибут
     hidden) <input type=file> НЕ вызывает onShowFileChooser, и кнопки «аватар»/
     «Импорт» молча не делают ничего (в браузере всё работает). Перехватываем
     клик на фазе capture и открываем системный выбор напрямую; выбранный файл
     подкладывается в тот же скрытый input нативным кодом (feedFileToPage:
     DataTransfer + событие change), поэтому обработчики app.js не меняются.
     В обычном браузере моста нет — клик идёт как обычно. */
  if (typeof document !== 'undefined') {
    document.addEventListener('click', function (e) {
      if (!window.AndroidBridge || typeof window.AndroidBridge.pickFile !== 'function') return;
      var t = e.target;
      if (!t || t.tagName !== 'INPUT' || String(t.type).toLowerCase() !== 'file') return;
      var accept = '';
      try { accept = String(t.getAttribute('accept') || ''); } catch (err) { }
      try {
        window.AndroidBridge.pickFile(accept.indexOf('image') !== -1 ? 'image' : 'file');
        e.preventDefault();    // не давать WebView запускать свой (нерабочий) выбор
        e.stopPropagation();
      } catch (err) {
        /* нативный выбор недоступен — оставляем поведение по умолчанию */
      }
    }, true);
  }

  if (typeof window.fetch !== 'function') return;

  var origFetch = window.fetch.bind(window);
  var pending = {};   // id -> {resolve, reject, timer}
  var nextId = 1;

  /* Страховка от бесконечной загрузки: если нативный код по какой-то причине
     не ответил (ответ потерялся, задача застряла в очереди пула), запрос
     отклоняется через RESPONSE_TIMEOUT_MS — пользователь увидит ошибку и
     сможет повторить, а не вечное «Загружаю поток…». Запас выше серверных
     таймаутов (15 с) и нативных (15 с подключение / 30 с чтение). */
  var RESPONSE_TIMEOUT_MS = 45 * 1000;

  /** Вызывается нативным кодом (evaluateJavascript), когда ответ получен или ошибка. */
  window.__nativeApiRespond = function (id, envelope) {
    var p = pending[id];
    if (!p) return; // ответ пришёл после unload/дубля — игнорируем
    clearTimeout(p.timer);
    delete pending[id];
    try {
      if (envelope && envelope.error) {
        p.reject(new TypeError('Сеть недоступна: ' + envelope.error));
        return;
      }
      var status = (envelope && typeof envelope.status === 'number') ? envelope.status : 502;
      if (status < 200 || status >= 600) status = 502; // Response такое не примет
      var headers = {};
      if (envelope && envelope.contentType) headers['Content-Type'] = envelope.contentType;
      var body = null;
      // у 204/205/304 тела быть не должно (сервер их не шлёт, но на всякий случай)
      var noBody = (status === 204 || status === 205 || status === 304);
      if (!noBody && envelope && envelope.bodyB64) {
        var bin = atob(envelope.bodyB64);
        var arr = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        body = arr;
      }
      p.resolve(new Response(body, { status: status, headers: headers }));
    } catch (e) {
      p.reject(new TypeError('Сбой обработки ответа сервера: ' + e.message));
    }
  };

  /* --- LiveJournal с телефона ---
     LJ блокирует IP дата-центров (сервер rss.nuacho.top) на уровне TCP —
     сервер такой фид сам не скачает. Внутри APK XML качает устройство
     (домашний/мобильный IP не в бане) через AndroidBridge.fetchFeed, а
     тот отправляет его серверу на разбор (POST /api/feed {url, xmlB64}):
     parseFeed и фильтрация рекламы остаются на сервере, страница получает
     обычный разобранный JSON. В браузере моста нет — ЖЖ-фиды там не
     грузятся (CORS в обход не пустить), принято как ограничение веб-версии. */
  function isLiveJournalUrl(raw) {
    try {
      var h = new URL(raw).hostname.toLowerCase();
      return /(^|\.)(?:livejournal\.(?:com|ru)|lj\.ru)$/.test(h);
    } catch (e) {
      return false;
    }
  }

  window.fetch = function (input, init) {
    // Вне APK (браузер, CDP-тесты) — обычный fetch
    if (!window.AndroidBridge || typeof window.AndroidBridge.apiRequest !== 'function') {
      return origFetch(input, init);
    }
    var url;
    try {
      var href = (typeof input === 'string') ? input : ((input && input.url) || '');
      url = new URL(href, location.href);
    } catch (e) {
      return origFetch(input, init);
    }
    // Только свой origin и только /api/* — остальное (картинки, ассеты) как было
    if (url.origin !== location.origin || url.pathname.indexOf('/api/') !== 0) {
      return origFetch(input, init);
    }

    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var bodyStr = (init && typeof init.body === 'string') ? init.body : '';

    // ЖЖ-фиды качает само устройство (сервер не может: LJ блокирует его IP)
    var ljFeedUrl = (method === 'GET' && url.pathname === '/api/feed')
      ? url.searchParams.get('url') : null;
    if (ljFeedUrl && isLiveJournalUrl(ljFeedUrl)
        && typeof window.AndroidBridge.fetchFeed === 'function') {
      var ljId = nextId++;
      return new Promise(function (resolve, reject) {
        // Watchdog длиннее обычного: устройство само качает фид (до 15 с
        // подключение + 30 с чтение), потом отправляет серверу на разбор
        var timer = setTimeout(function () {
          delete pending[ljId];
          reject(new TypeError('Превышено время ожидания ответа от устройства'));
        }, RESPONSE_TIMEOUT_MS + 30 * 1000);
        pending[ljId] = { resolve: resolve, reject: reject, timer: timer };
        try {
          window.AndroidBridge.fetchFeed(ljId, ljFeedUrl);
        } catch (e) {
          clearTimeout(timer);
          delete pending[ljId];
          reject(new TypeError('Нативный мост недоступен: ' + e.message));
        }
      });
    }

    var id = nextId++;
    var pathWithQuery = url.pathname + url.search;

    return new Promise(function (resolve, reject) {
      // Watchdog: если ответ не пришёл вовремя — отклоняем запрос, чтобы
      // «Загружаю поток…» не висело вечно (см. RESPONSE_TIMEOUT_MS выше)
      var timer = setTimeout(function () {
        delete pending[id];
        reject(new TypeError('Превышено время ожидания ответа сервера'));
      }, RESPONSE_TIMEOUT_MS);
      pending[id] = { resolve: resolve, reject: reject, timer: timer };
      var bodyB64 = '';
      if (bodyStr) {
        try {
          // base64 от UTF-8 байтов — безопасно для любых символов (кириллица, эмодзи)
          var bytes = new TextEncoder().encode(bodyStr);
          var s = '';
          for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
          bodyB64 = btoa(s);
        } catch (e) {
          clearTimeout(timer);
          delete pending[id];
          reject(new TypeError('Не удалось закодировать тело запроса'));
          return;
        }
      }
      try {
        window.AndroidBridge.apiRequest(id, method, pathWithQuery, bodyB64);
      } catch (e) {
        clearTimeout(timer);
        delete pending[id];
        reject(new TypeError('Нативный мост недоступен: ' + e.message));
      }
    });
  };
})();