package ru.nuacho.rss;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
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
import java.util.zip.GZIPInputStream;

/**
 * Обёртка над WebView для RSS-читалки.
 *
 * Веб-приложение (тот же фронтенд, что и на десктопе) лежит в assets и открывается
 * по фиктивному https-origину appassets.androidplatform.net — так localStorage
 * работает как положено, без AndroidX. Запросы к /native/raw?url=... перехватываются
 * и проксируются через HttpURLConnection (в обход CORS). Парсинг потоков делает
 * фронтенд сам (RSSParser / RSSArticle из assets).
 */
public class MainActivity extends Activity {

    private static final String APP_ASSETS_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + APP_ASSETS_HOST + "/index.html";
    private static final String USER_AGENT =
            "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 NuachoRSS/1.0";
    private static final int REQUEST_OPEN_FILE = 1001;
    private static final int MAX_REDIRECTS = 8;

    // Цвета фона тем — чтобы статус-бар не диссонировал с содержимым
    private static final int DARK_BG = 0xFF14161A;   // --bg тёмной темы
    private static final int LIGHT_BG = 0xFFF6F7F9;  // --bg светлой темы

    private WebView webView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        setContentView(webView);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);                       // localStorage: подписки, прочитанное, тема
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
    /* Перехват запросов: assets + нативный прокси                        */
    /* ------------------------------------------------------------------ */

    private class MainWebViewClient extends WebViewClient {

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!APP_ASSETS_HOST.equals(uri.getHost())) {
                return null; // не наш origins — пусть WebView разбирается сам
            }
            String path = uri.getPath() == null ? "/" : uri.getPath();
            if (path.startsWith("/native/raw")) {
                return proxyFetch(uri.getQueryParameter("url"));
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
            // Импорт подписок: показываем системный выбор файла, содержимое читаем сами
            // и подкладываем в <input type=file> через DataTransfer (см. feedFileToPage).
            Intent intent;
            try {
                intent = fileChooserParams.createIntent();
                intent.setType("*/*"); // показываем все файлы; формат всё равно проверит приложение
            } catch (Exception e) {
                return false;
            }
            try {
                startActivityForResult(intent, REQUEST_OPEN_FILE);
                return true;
            } catch (ActivityNotFoundException e) {
                Toast.makeText(MainActivity.this, "Нет приложения для выбора файла", Toast.LENGTH_SHORT).show();
                return false;
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_OPEN_FILE) return;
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

    /** Кладёт байты файла в #import-file и запускает обработчик импорта на странице. */
    private void feedFileToPage(byte[] bytes) {
        String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
        String js = "(function(){try{" +
                "var b64='" + b64 + "';" +
                "var bin=atob(b64);var arr=new Uint8Array(bin.length);" +
                "for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);" +
                "var file=new File([arr],'rss-subscriptions.json',{type:'application/json'});" +
                "var dt=new DataTransfer();dt.items.add(file);" +
                "var input=document.getElementById('import-file');" +
                "if(!input)return;" +
                "input.files=dt.files;" +
                "input.dispatchEvent(new Event('change',{bubbles:true}));" +
                "}catch(e){console.error('import inject error',e);}})();";
        webView.evaluateJavascript(js, null);
    }

    /* ------------------------------------------------------------------ */
    /* JS-мост                                                            */
    /* ------------------------------------------------------------------ */

    private class AndroidBridge {

        /** Экспорт подписок: в «Загрузки» (API 29+), иначе в каталог приложения. */
        @JavascriptInterface
        public void exportSubs(final String json) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= 29) {
                            ContentValues cv = new ContentValues();
                            cv.put(MediaStore.Downloads.DISPLAY_NAME, "rss-subscriptions.json");
                            cv.put(MediaStore.Downloads.MIME_TYPE, "application/json");
                            cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                            Uri target = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                            if (target != null) {
                                OutputStream out = getContentResolver().openOutputStream(target);
                                if (out != null) {
                                    try { out.write(json.getBytes("UTF-8")); } finally { out.close(); }
                                    return; // успех — сообщение покажет само приложение
                                }
                            }
                        }
                        // Запасной путь (API < 29 или MediaStore отказал)
                        File dir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
                        File file = new File(dir, "rss-subscriptions.json");
                        OutputStream out = new FileOutputStream(file);
                        try { out.write(json.getBytes("UTF-8")); } finally { out.close(); }
                        toast("Подписки сохранены: " + file.getAbsolutePath());
                    } catch (Exception e) {
                        toast("Не удалось сохранить подписки: " + e.getMessage());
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
    /* отдача assets                                                      */
    /* ------------------------------------------------------------------ */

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

    /* ------------------------------------------------------------------ */
    /* нативный прокси: /native/raw?url=...                              */
    /* ------------------------------------------------------------------ */

    private WebResourceResponse proxyFetch(String target) {
        if (target == null || target.trim().isEmpty()) {
            return errorResponse(400, "Не указан url");
        }
        String current = target.trim();
        try {
            for (int i = 0; i < MAX_REDIRECTS; i++) {
                URL url = new URL(current);
                String scheme = url.getProtocol();
                if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                    return errorResponse(400, "Поддерживаются только http и https");
                }
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(false); // редиректы ходим сами: HttpURLConnection не переходит между http и https
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setRequestProperty("User-Agent", USER_AGENT);
                conn.setRequestProperty("Accept",
                        "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html, */*");
                conn.setRequestProperty("Accept-Language", "ru,en;q=0.8");
                conn.setRequestProperty("Accept-Encoding", "gzip");

                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (location == null || location.trim().isEmpty()) break;
                    current = new URL(url, location.trim()).toString(); // разрешаем относительные Location
                    continue;
                }

                String reason = conn.getResponseMessage();
                if (reason == null) reason = (code >= 400) ? "Error" : "OK";

                InputStream raw = (code >= 400) ? conn.getErrorStream() : conn.getInputStream();
                if (raw == null) raw = new ByteArrayInputStream(new byte[0]);
                String contentEncoding = conn.getContentEncoding();
                InputStream in = raw;
                if (contentEncoding != null && contentEncoding.toLowerCase(Locale.US).contains("gzip")) {
                    in = new GZIPInputStream(raw);
                }

                String contentType = conn.getContentType();
                String mime = "application/octet-stream";
                String charset = "UTF-8";
                if (contentType != null && !contentType.trim().isEmpty()) {
                    String[] parts = contentType.split(";");
                    mime = parts[0].trim().toLowerCase(Locale.US);
                    for (int p = 1; p < parts.length; p++) {
                        String attr = parts[p].trim().toLowerCase(Locale.US);
                        if (attr.startsWith("charset=")) {
                            charset = attr.substring("charset=".length()).trim();
                        }
                    }
                }

                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-store");

                boolean binary = mime.startsWith("image/") || mime.startsWith("video/")
                        || mime.startsWith("audio/") || mime.startsWith("font/");
                if (binary) {
                    return new WebResourceResponse(mime, null, code, reason, headers, in);
                }
                // Текст: декодируем в заявленной кодировке и отдаём как UTF-8 (иначе кириллица в win-1251 фидах ломается)
                String body = readText(in, charset);
                byte[] utf8 = body.getBytes("UTF-8");
                return new WebResourceResponse(mime, "utf-8", code, reason, headers,
                        new ByteArrayInputStream(utf8));
            }
            return errorResponse(502, "Слишком много перенаправлений");
        } catch (Exception e) {
            return errorResponse(502, "Сеть недоступна: " + e.getMessage());
        }
    }

    private String readText(InputStream in, String charset) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int n;
        while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
        byte[] raw = buf.toByteArray();
        String cs = (charset == null || charset.trim().isEmpty()) ? "UTF-8" : charset.trim();
        try {
            return new String(raw, cs);
        } catch (Exception e) {
            return new String(raw, "UTF-8"); // неизвестная кодировка — считаем UTF-8
        }
    }

    private WebResourceResponse errorResponse(int code, String message) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        try {
            byte[] body = message.getBytes("UTF-8");
            return new WebResourceResponse("text/plain", "utf-8", code, "Error", headers,
                    new ByteArrayInputStream(body));
        } catch (Exception e) {
            return new WebResourceResponse("text/plain", "utf-8", code, "Error", headers,
                    new ByteArrayInputStream(new byte[0]));
        }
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
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}