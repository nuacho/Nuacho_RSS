package ru.nuacho.rss;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Message;
import android.provider.MediaStore;
import android.text.TextUtils;
import android.util.Base64;
import android.view.View;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPInputStream;

/**
 * Обёртка над WebView для RSS-читалки — клиента сервера rss.nuacho.top.
 *
 * Серверный фронтенд (server/public) лежит в assets и открывается по фиктивному
 * https-origину appassets.androidplatform.net — так localStorage работает как
 * положено, без AndroidX. Запросы /api/* перехватывает native-shim.js и отправляет
 * через AndroidBridge.apiRequest на нативный поток (ServerApiClient -> HttpURLConnection
 * к https://rss.nuacho.top): так работают все методы (GET/POST/PATCH/DELETE) и
 * сессионная cookie rss_sess хранится в SharedPreferences и переживает перезапуск.
 * Сессия и источники пользователя живут на сервере, под каждым аккаунтом — свои данные.
 */
public class MainActivity extends Activity {

    private static final String APP_ASSETS_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + APP_ASSETS_HOST + "/index.html";
    private static final String SERVER_BASE = "https://rss.nuacho.top";
    private static final String USER_AGENT =
            "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 NuachoRSS/1.3";
    private static final int REQUEST_OPEN_FILE = 1001;

    // Цвета фона тем — чтобы статус-бар не диссонировал с содержимым
    private static final int DARK_BG = 0xFF14161A;   // --bg тёмной темы
    private static final int LIGHT_BG = 0xFFF6F7F9;  // --bg светлой темы

    private WebView webView;
    private SharedPreferences prefs;
    private ServerApiClient apiClient;
    private ExecutorService ioPool;

    // Callback onShowFileChooser: WebView требует, чтобы каждый был разрешён
    // (даже при отмене) — иначе следующий выбор файла молча «залипает».
    // Выбор файлов теперь идёт через AndroidBridge.pickFile (см. native-shim.js);
    // этот путь — запасной, плюс страховка от «залипания».
    private android.webkit.ValueCallback<Uri[]> pendingFileCallback = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Сессия сервера: сохраняем cookie rss_sess, чтобы вход переживал перезапуск
        prefs = getSharedPreferences("rss-account", MODE_PRIVATE);
        apiClient = new ServerApiClient(SERVER_BASE, USER_AGENT);
        apiClient.setSessionCookie(prefs.getString("session_cookie", ""));
        ioPool = Executors.newFixedThreadPool(8); // запросы к API — вне UI-потока

        // chrome://inspect включаем только в debuggable-сборках
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        webView = new WebView(this);
        setContentView(webView);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);                       // localStorage: тема и свёрнутые папки
        s.setAllowFileAccess(false);                        // всё отдаём из assets через перехват
        s.setSupportMultipleWindows(true);                  // ссылки с target="_blank"
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW); // в старых фидах http-картинки
        s.setUserAgentString(USER_AGENT);

        webView.setBackgroundColor(LIGHT_BG);               // чтобы не мигало белым до отрисовки темы

        webView.setWebViewClient(new MainWebViewClient());
        webView.setWebChromeClient(new MainChromeClient());

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
        webView.loadUrl(START_URL);
    }

    /* ------------------------------------------------------------------ */
    /* Перехват запросов: всё из assets                                    */
    /* ------------------------------------------------------------------ */

    private class MainWebViewClient extends WebViewClient {

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!APP_ASSETS_HOST.equals(uri.getHost())) {
                return null; // не наш origins (картинки статей) — пусть WebView грузит сам
            }
            String path = uri.getPath() == null ? "/" : uri.getPath();
            if (path.startsWith("/api/")) {
                return proxyApiRequest(path, uri.getEncodedQuery());
            }
            return serveAsset(path);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String scheme = uri.getScheme();
            if (scheme == null) return false;
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return false; // about:blank, data: и т.п. — оставляем WebView
            }
            if (APP_ASSETS_HOST.equals(uri.getHost())) {
                return false; // внутри приложения
            }
            openExternal(uri.toString());
            return true;
        }
    }

    private class MainChromeClient extends WebChromeClient {

        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            // target="_blank": URL станет известен, когда «ловушечный» WebView получит навигацию —
            // сразу перехватываем её и открываем во внешнем браузере.
            WebView trap = new WebView(view.getContext());
            trap.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                    openExternal(req.getUrl().toString());
                    return true;
                }
            });
            WebView.WebViewTransport transport = view.new WebViewTransport();
            transport.setWebView(trap);
            resultMsg.obj = transport;
            resultMsg.sendToTarget();
            return true;
        }

        @Override
        public boolean onShowFileChooser(WebView view,
                                         android.webkit.ValueCallback<Uri[]> filePathCallback,
                                         FileChooserParams fileChooserParams) {
            // Выбор файла (импорт подписок или аватар): показываем системный выбор,
            // содержимое читаем сами и подкладываем в нужный <input type=file> через
            // DataTransfer — картинка уйдёт в #avatar-file, OPML/JSON в #import-file
            // (onShowFileChooser не говорит, какой input кликнули, — см. feedFileToPage).
            //
            // Callback сохраняем и ОБЯЗАНЫ разрешить на любом пути (onReceiveValue(null)
            // при отмене и после обработки в onActivityResult): если оставить неразрешённым,
            // WebView «залипает» — на следующее нажатие onShowFileChooser не вызывается,
            // и кнопка молча не делает ничего. (Фактически выбор теперь идёт через
            // AndroidBridge.pickFile — native-shim.js перехватывает клик по скрытому
            // input, потому что на части версий WebView его .click() по скрытому input
            // onShowFileChooser не вызывает; этот путь — запасной.)
            if (pendingFileCallback != null) {
                try { pendingFileCallback.onReceiveValue(null); } catch (Throwable ignored) { }
            }
            pendingFileCallback = filePathCallback;
            Intent intent;
            try {
                intent = fileChooserParams.createIntent();
                intent.setType("*/*"); // показываем все файлы; формат всё равно проверит приложение
            } catch (Exception e) {
                pendingFileCallback = null;
                try { filePathCallback.onReceiveValue(null); } catch (Throwable ignored) { }
                return false;
            }
            try {
                startActivityForResult(intent, REQUEST_OPEN_FILE);
                return true;
            } catch (ActivityNotFoundException e) {
                pendingFileCallback = null;
                try { filePathCallback.onReceiveValue(null); } catch (Throwable ignored) { }
                Toast.makeText(MainActivity.this, "Нет приложения для выбора файла", Toast.LENGTH_SHORT).show();
                return false;
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_OPEN_FILE) return;
        // Разрешаем callback onShowFileChooser на ЛЮБОМ пути (результат через него не
        // передаём — файл подкладывается в страницу в feedFileToPage): иначе WebView
        // «залипает» и на следующий выбор файла его не вызывает
        final android.webkit.ValueCallback<Uri[]> callback = pendingFileCallback;
        pendingFileCallback = null;
        if (callback != null) {
            try { callback.onReceiveValue(null); } catch (Throwable ignored) { }
        }
        if (resultCode != RESULT_OK || data == null || data.getData() == null) return;

        Uri uri = data.getData();
        try {
            byte[] bytes;
            InputStream in = getContentResolver().openInputStream(uri);
            if (in == null) return;
            try {
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                int n;
                while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
                bytes = buf.toByteArray();
            } finally {
                in.close();
            }
            feedFileToPage(bytes);
        } catch (IOException e) {
            Toast.makeText(this, "Не удалось прочитать файл", Toast.LENGTH_SHORT).show();
        }
    }

    /**
     * Кладёт байты выбранного файла на страницу и запускает обработчик:
     * картинки (JPEG/PNG/GIF/WebP — определяем по первым байтам) уходят
     * в #avatar-file (смена аватара), OPML/JSON — в #import-file (импорт
     * подписок). Направление — по содержимому файла: onShowFileChooser
     * не сообщает, какой именно input на странице кликнули.
     */
    private void feedFileToPage(byte[] bytes) {
        String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
        String imageMime = sniffImageMime(bytes);
        // OPML начинается с '<', JSON — с '{'/'['; BOM и пробелы пропускаем
        String head = "";
        for (byte b : bytes) {
            int c = b & 0xFF;
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == 0xEF || c == 0xBB || c == 0xBF) continue;
            head = String.valueOf((char) c);
            break;
        }
        boolean isOpml = "<".equals(head);
        String targetId;
        String name;
        String mime;
        if (imageMime != null) {
            targetId = "avatar-file";
            mime = imageMime;
            name = "avatar" + extForImageMime(imageMime);
        } else {
            targetId = "import-file";
            name = isOpml ? "rss-subscriptions.opml" : "rss-subscriptions.json";
            mime = isOpml ? "text/x-opml" : "application/json";
        }
        String js = "(function(){try{" +
                "var b64='" + b64 + "';" +
                "var bin=atob(b64);var arr=new Uint8Array(bin.length);" +
                "for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);" +
                "var file=new File([arr],'"+ name +"',{type:'"+ mime +"'});" +
                "var dt=new DataTransfer();dt.items.add(file);" +
                "var input=document.getElementById('" + targetId + "');" +
                "if(!input)return;" +
                "input.files=dt.files;" +
                "input.dispatchEvent(new Event('change',{bubbles:true}));" +
                "}catch(e){console.error('file inject error',e);}})();";
        webView.evaluateJavascript(js, null);
    }

    /** MIME картинки по первым байтам («магическим числам»); null — если файл не картинка. */
    private static String sniffImageMime(byte[] b) {
        if (b == null || b.length < 4) return null;
        if ((b[0] & 0xFF) == 0xFF && (b[1] & 0xFF) == 0xD8) return "image/jpeg";                    // JPEG
        if ((b[0] & 0xFF) == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G') return "image/png";  // PNG
        if (b[0] == 'G' && b[1] == 'I' && b[2] == 'F' && b[3] == '8') return "image/gif";            // GIF
        if (b.length >= 12 && b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F'
                && b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return "image/webp";  // WebP
        return null;
    }

    /** Расширение файла под MIME картинки — для имени, которое увидит страница. */
    private static String extForImageMime(String mime) {
        if ("image/png".equals(mime)) return ".png";
        if ("image/gif".equals(mime)) return ".gif";
        if ("image/webp".equals(mime)) return ".webp";
        return ".jpg";
    }

    /* ------------------------------------------------------------------ */
    /* JS-мост                                                            */
    /* ------------------------------------------------------------------ */

    private class AndroidBridge {

        /**
         * Запрос к API сервера — вне UI-потока (их много: refreshAllSources
         * шлёт по запросу на каждый источник). Ответ уходит в JS через
         * window.__nativeApiRespond(id, envelope); ошибки — envelope.error.
         */
        @JavascriptInterface
        public void apiRequest(final int id, final String method, final String path, final String bodyB64) {
            ioPool.execute(new Runnable() {
                @Override
                public void run() {
                    String envelope;
                    try {
                        String body = null;
                        if (bodyB64 != null && !bodyB64.isEmpty()) {
                            body = new String(Base64.decode(bodyB64, Base64.NO_WRAP), "UTF-8");
                        }
                        ServerApiClient.Result result = apiClient.request(method, path, body);
                        // Сохраняем cookie: сервер её обновляет при входе и гасит при выходе
                        prefs.edit().putString("session_cookie", apiClient.getSessionCookie()).apply();
                        JSONObject env = new JSONObject();
                        env.put("status", result.status);
                        if (result.contentType != null) env.put("contentType", result.contentType);
                        env.put("bodyB64", Base64.encodeToString(result.body, Base64.NO_WRAP));
                        envelope = env.toString();
                    } catch (Throwable e) {
                        // Throwable, а не Exception: даже при Error (например,
                        // OutOfMemoryError) обязаны ответить в JS, иначе запрос
                        // повиснет навсегда (подстраховка — watchdog в native-shim.js)
                        try {
                            JSONObject env = new JSONObject();
                            env.put("error", String.valueOf(e.getMessage()));
                            envelope = env.toString();
                        } catch (Throwable inner) {
                            envelope = "{\"error\":\"internal\"}";
                        }
                    }
                    final String js = "window.__nativeApiRespond(" + id + "," + envelope + ");";
                    if (webView != null) webView.post(new Runnable() {
                        @Override
                        public void run() {
                            if (webView != null) webView.evaluateJavascript(js, null);
                        }
                    });
                }
            });
        }

        /**
         * Загрузка ЖЖ-фида с устройства. LiveJournal блокирует IP дата-центров
         * (сервер rss.nuacho.top) на уровне TCP, поэтому телефон качает XML сам
         * (домашний/мобильный IP не в бане) и отправляет его серверу на разбор
         * (POST /api/feed {url, xmlB64}) — parseFeed и фильтрация рекламы
         * остаются на сервере. Ответ — как у apiRequest:
         * window.__nativeApiRespond(id, envelope); страница получает обычный
         * разобранный JSON. Перенаправляет сюда только native-shim.js (GET
         * /api/feed?url=<livejournal…>), в браузере моста нет.
         */
        @JavascriptInterface
        public void fetchFeed(final int id, final String feedUrl) {
            ioPool.execute(new Runnable() {
                @Override
                public void run() {
                    String envelope;
                    try {
                        byte[] xml = fetchUrlBytes(feedUrl);
                        JSONObject body = new JSONObject();
                        body.put("url", feedUrl);
                        body.put("xmlB64", Base64.encodeToString(xml, Base64.NO_WRAP));
                        ServerApiClient.Result result = apiClient.request("POST", "/api/feed", body.toString());
                        // Сервер мог обновить сессию — сохраняем, как и после apiRequest
                        prefs.edit().putString("session_cookie", apiClient.getSessionCookie()).apply();
                        JSONObject env = new JSONObject();
                        env.put("status", result.status);
                        if (result.contentType != null) env.put("contentType", result.contentType);
                        env.put("bodyB64", Base64.encodeToString(result.body, Base64.NO_WRAP));
                        envelope = env.toString();
                    } catch (Throwable e) {
                        // Та же страховка, что и в apiRequest: обязаны ответить
                        // в JS на любом пути, иначе запрос повиснет навсегда
                        try {
                            JSONObject env = new JSONObject();
                            env.put("error", String.valueOf(e.getMessage()));
                            envelope = env.toString();
                        } catch (Throwable inner) {
                            envelope = "{\"error\":\"internal\"}";
                        }
                    }
                    final String js = "window.__nativeApiRespond(" + id + "," + envelope + ");";
                    if (webView != null) webView.post(new Runnable() {
                        @Override
                        public void run() {
                            if (webView != null) webView.evaluateJavascript(js, null);
                        }
                    });
                }
            });
        }

        /**
         * Открыть системный выбор файла напрямую с нативной стороны — в обход скрытого
         * <input type=file> на странице. На части версий Android WebView программный
         * .click() по скрытому (атрибут hidden) input НЕ вызывает onShowFileChooser —
         * кнопки «аватар»/«Импорт» молча не делают ничего (в десктопном браузере работает).
         * native-shim.js перехватывает клик по input[type=file] и зовёт сюда; результат
         * приходит обычным путём onActivityResult -> feedFileToPage (байты файла
         * подкладываются в нужный input через DataTransfer).
         * hint: "image" — выбор картинки (аватар), иначе показываем все файлы.
         */
        @JavascriptInterface
        public void pickFile(final String hint) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                        intent.addCategory(Intent.CATEGORY_OPENABLE);
                        intent.setType("image".equals(hint) ? "image/*" : "*/*");
                        startActivityForResult(intent, REQUEST_OPEN_FILE);
                    } catch (ActivityNotFoundException e) {
                        toast("Нет приложения для выбора файла");
                    }
                }
            });
        }

        /** Экспорт файла (OPML подписок): в «Загрузки» (API 29+), иначе в каталог приложения. */
        @JavascriptInterface
        public void exportFile(final String name, final String mime, final String text) {
            // Имя файла — только безопасные символы, без путей
            String safeName = name == null ? "export.txt" : name.replaceAll("[^A-Za-z0-9._-]", "_");
            String safeMime = (mime == null || mime.trim().isEmpty()) ? "application/octet-stream" : mime.trim();
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= 29) {
                            ContentValues cv = new ContentValues();
                            cv.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                            cv.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                            cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                            Uri target = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                            if (target != null) {
                                OutputStream out = getContentResolver().openOutputStream(target);
                                if (out != null) {
                                    try { out.write(text.getBytes("UTF-8")); } finally { out.close(); }
                                    return; // успех — сообщение покажет сама страница
                                }
                            }
                        }
                        // Запасной путь (API < 29 или MediaStore отказал)
                        File dir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
                        File file = new File(dir, safeName);
                        OutputStream out = new FileOutputStream(file);
                        try { out.write(text.getBytes("UTF-8")); } finally { out.close(); }
                        toast("Файл сохранён: " + file.getAbsolutePath());
                    } catch (Exception e) {
                        toast("Не удалось сохранить файл: " + e.getMessage());
                    }
                }
            });
        }

        /** Красит статус-бар под тему (вызывается из applyTheme). */
        @JavascriptInterface
        public void setStatusBar(final boolean dark) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    getWindow().setStatusBarColor(dark ? DARK_BG : LIGHT_BG);
                    if (Build.VERSION.SDK_INT >= 30) {
                        int appearance = dark ? 0 : WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS;
                        getWindow().getInsetsController().setSystemBarsAppearance(
                                appearance, WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS);
                    } else {
                        View decor = getWindow().getDecorView();
                        int flags = decor.getSystemUiVisibility();
                        if (dark) flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        else flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        decor.setSystemUiVisibility(flags);
                    }
                }
            });
        }
    }

    /* ------------------------------------------------------------------ */
    /* отдача assets и прокси API-ресурсов                               */
    /* ------------------------------------------------------------------ */

    /**
     * Скачивает URL с самого устройства (AndroidBridge.fetchFeed): для ЖЖ-
     * фидов, которые сервер сам тянуть не может — LJ блокирует IP
     * дата-центров. Редиректы проходим вручную (как ServerApiClient),
     * gzip расжимаем, лимит 16 МБ. Бросает IOException — вызывающий код
     * превращает её в envelope.error для JS.
     */
    private byte[] fetchUrlBytes(String target) throws IOException {
        String current = target;
        for (int i = 0; i < 5; i++) {
            URL url = new URL(current);
            String scheme = url.getProtocol();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                throw new IOException("Неподдерживаемый протокол: " + scheme);
            }
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            try {
                conn.setRequestMethod("GET");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                conn.setRequestProperty("User-Agent", USER_AGENT);
                conn.setRequestProperty("Accept", "application/rss+xml, application/xml, text/xml, */*;q=0.8");
                conn.setRequestProperty("Accept-Encoding", "gzip");

                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.trim().isEmpty()) {
                        throw new IOException("Редирект без Location");
                    }
                    current = new URL(url, location.trim()).toString(); // относительные Location разрешаем
                    continue;
                }
                if (code < 200 || code >= 300) {
                    throw new IOException("Источник ответил " + code);
                }

                InputStream raw = conn.getInputStream();
                InputStream in = raw;
                String encoding = conn.getContentEncoding();
                if (encoding != null && encoding.toLowerCase().contains("gzip")) {
                    in = new GZIPInputStream(raw);
                }
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                int n;
                long total = 0;
                try {
                    while ((n = in.read(chunk)) >= 0) {
                        total += n;
                        if (total > 16 * 1024 * 1024) throw new IOException("Файл слишком большой");
                        buf.write(chunk, 0, n);
                    }
                } finally {
                    in.close();
                }
                return buf.toByteArray();
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("Слишком много перенаправлений");
    }

    /**
     * Ресурсы API из assets-origins (сейчас это картинки постов: страница
     * ставит img src="/api/img?url=...", потому что некоторые CDN блокируют
     * загрузку картинок по региону). Идём через ServerApiClient с сохранённой
     * cookie — метод синхронный, но WebView вызывает его не в UI-потоке.
     */
    private WebResourceResponse proxyApiRequest(String path, String encodedQuery) {
        String pathAndQuery = (encodedQuery == null || encodedQuery.isEmpty())
                ? path : path + "?" + encodedQuery;
        ServerApiClient.Result result;
        try {
            result = apiClient.request("GET", pathAndQuery, null);
        } catch (IOException e) {
            return errorResponse(502, "Не удалось загрузить через сервер: " + e.getMessage());
        }
        // Сервер мог обновить сессию — сохраняем, как и после bridge-запросов
        prefs.edit().putString("session_cookie", apiClient.getSessionCookie()).apply();
        if (result.status >= 400 || result.body == null) {
            return errorResponse(result.status, "Сервер вернул " + result.status);
        }
        String mime = result.contentType == null ? "application/octet-stream" : result.contentType;
        Map<String, String> headers = new HashMap<>();
        // Иконки сайтов неизменны — позволяем WebView кэшировать их на сутки
        // (иначе каждый ре-рендер столбика источников заново запрашивал бы
        // иконки всех видимых источников). Остальное — no-store.
        headers.put("Cache-Control", path.startsWith("/api/favicon") ? "public, max-age=86400" : "no-store");
        boolean text = mime.startsWith("text/") || mime.contains("json");
        return new WebResourceResponse(mime, text ? "utf-8" : null, result.status, "OK", headers,
                new ByteArrayInputStream(result.body));
    }

    private WebResourceResponse serveAsset(String path) {
        if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
        String assetPath = path.startsWith("/") ? path.substring(1) : path;
        try {
            InputStream in = getAssets().open(assetPath);
            String mime = mimeFor(assetPath);
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store"); // assets не должны протухать между сборками
            boolean binary = mime.startsWith("image/") || "application/octet-stream".equals(mime);
            return new WebResourceResponse(mime, binary ? null : "utf-8", 200, "OK", headers, in);
        } catch (IOException e) {
            return errorResponse(404, "Файл не найден: " + path);
        }
    }

    private String mimeFor(String path) {
        String lower = path.toLowerCase(Locale.US);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".xml")) return "application/xml";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".gif")) return "image/gif";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".ico")) return "image/x-icon";
        return "application/octet-stream";
    }

    /**
     * Ошибка для WebView-ресурса. Тело — JSON ({"error": "..."}), а не голый
     * текст: если такой ответ попадёт в fetch(), фронтенд спокойно разберёт его
     * и покажет причину, а не «Сервер вернул не JSON».
     */
    private WebResourceResponse errorResponse(int code, String message) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        byte[] body;
        try {
            body = ("{\"error\":" + jsonQuote(message) + "}").getBytes("UTF-8");
        } catch (Exception e) {
            body = new byte[0];
        }
        return new WebResourceResponse("application/json", "utf-8", code, "Error", headers,
                new ByteArrayInputStream(body));
    }

    /** Экранирование строки для встраивания в JSON-тело. */
    private static String jsonQuote(String s) {
        if (s == null) return "\"\"";
        StringBuilder sb = new StringBuilder(s.length() + 2);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') sb.append('\\').append(c);
            else if (c == '\n') sb.append("\\n");
            else if (c == '\r') sb.append("\\r");
            else if (c == '\t') sb.append("\\t");
            else if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
            else sb.append(c);
        }
        return sb.append('"').toString();
    }

    /* ------------------------------------------------------------------ */
    /* прочее                                                            */
    /* ------------------------------------------------------------------ */

    private void openExternal(String url) {
        if (TextUtils.isEmpty(url)) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            toast("Нет браузера для открытия ссылки");
        }
    }

    private void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) webView.onPause();
    }

    @Override
    protected void onDestroy() {
        if (ioPool != null) {
            ioPool.shutdownNow();
            ioPool = null;
        }
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}