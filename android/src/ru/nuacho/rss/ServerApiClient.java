package ru.nuacho.rss;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.zip.GZIPInputStream;

/**
 * HTTP-клиент API сервера (rss.nuacho.top) для APK.
 *
 * Чистая Java (только java.net/java.io), без зависимостей от Android — этот же
 * класс тестируется на обычной JVM (android/test/ServerApiClientTest.java).
 *
 * Сессионная cookie (rss_sess) живёт в поле sessionCookie: отправляется в
 * каждом запросе и обновляется по Set-Cookie из ответа (пустое значение —
 * сервер гасит cookie, т.е. выход из аккаунта). MainActivity сохраняет актуальное значение в SharedPreferences.
 */
public class ServerApiClient {

    /** Ответ сервера как есть: код, Content-Type и тело (байты). */
    public static class Result {
        public final int status;
        public final String contentType; // может быть null
        public final byte[] body;

        Result(int status, String contentType, byte[] body) {
            this.status = status;
            this.contentType = contentType;
            this.body = body;
        }
    }

    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;

    private final String serverBase; // например https://rss.nuacho.top
    private final String userAgent;

    private volatile String sessionCookie = "";

    public ServerApiClient(String serverBase, String userAgent) {
        this.serverBase = serverBase;
        this.userAgent = userAgent;
    }

    public String getSessionCookie() {
        return sessionCookie;
    }

    public void setSessionCookie(String value) {
        sessionCookie = value == null ? "" : value;
    }

    /**
     * Запрос к API; бросает IOException на сетевых ошибках/таймаутах —
     * решение, как показать ошибку, принимает вызывающий код.
     * Редиректы (301/302/303/307/308) проходит вручную, повторно отправляя тело.
     */
    public Result request(String method, String pathAndQuery, String body) throws IOException {
        byte[] bodyBytes = (body == null || body.isEmpty()) ? null : body.getBytes("UTF-8");
        String current = serverBase + pathAndQuery;
        for (int i = 0; i < MAX_REDIRECTS; i++) {
            URL url = new URL(current);
            String scheme = url.getProtocol();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                throw new IOException("Неподдерживаемый протокол: " + scheme);
            }
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            try {
                conn.setRequestMethod(method); // Android принимает в т.ч. PATCH
                conn.setInstanceFollowRedirects(false); // редиректы обрабатываем сами
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                conn.setRequestProperty("User-Agent", userAgent);
                conn.setRequestProperty("Accept", "application/json, */*");
                conn.setRequestProperty("Accept-Encoding", "gzip");
                String cookie = sessionCookie;
                if (cookie != null && !cookie.isEmpty()) {
                    conn.setRequestProperty("Cookie", "rss_sess=" + cookie);
                }
                if (bodyBytes != null) {
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(bodyBytes.length);
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    OutputStream out = conn.getOutputStream();
                    try { out.write(bodyBytes); } finally { out.close(); }
                }

                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.trim().isEmpty()) {
                        throw new IOException("Редирект без Location");
                    }
                    current = new URL(url, location.trim()).toString(); // относительные Location разрешаем
                    continue;
                }

                InputStream raw = (code >= 400) ? conn.getErrorStream() : conn.getInputStream();
                if (raw == null) raw = new ByteArrayInputStream(new byte[0]);
                byte[] respBytes;
                String encoding = conn.getContentEncoding();
                if (encoding != null && encoding.toLowerCase().contains("gzip")) {
                    respBytes = readAll(new GZIPInputStream(raw));
                } else {
                    respBytes = readAll(raw);
                }
                raw.close();

                captureSessionCookie(conn.getHeaderField("Set-Cookie"));

                return new Result(code, conn.getContentType(), respBytes);
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("Слишком много перенаправлений");
    }

    /** Значение rss_sess из заголовка Set-Cookie; null — заголовок не про нас. */
    static String parseSetCookieSession(String header) {
        if (header == null) return null;
        String part = header.trim();
        int semi = part.indexOf(';');
        if (semi >= 0) part = part.substring(0, semi);
        if (!part.startsWith("rss_sess=")) return null;
        return part.substring("rss_sess=".length()).trim();
    }

    private void captureSessionCookie(String setCookie) {
        String value = parseSetCookieSession(setCookie);
        if (value != null) {
            sessionCookie = value; // пустая строка — сервер гасит cookie (выход)
        }
    }

    static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int n;
        while ((n = in.read(chunk)) >= 0) buf.write(chunk, 0, n);
        return buf.toByteArray();
    }
}
