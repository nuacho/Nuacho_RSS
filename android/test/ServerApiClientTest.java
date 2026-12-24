package ru.nuacho.rss;

/**
 * Контрактный тест ServerApiClient против боевого сервера rss.nuacho.top.
 * Запускается на обычной JVM (без Android):
 *   javac -d test\out src\ru\nuacho\rss\ServerApiClient.java test\ServerApiClientTest.java
 *   java -cp test\out ru.nuacho.rss.ServerApiClientTest
 *
 * Регистрирует одноразового пользователя, проверяет вход/сессию/CRUD источников
 * и выход. Одноразового пользователя потом удаляют на сервере (cleanup).
 */
public class ServerApiClientTest {

    private static int passed = 0;
    private static int failed = 0;

    static void check(boolean cond, String name) {
        if (cond) { passed++; System.out.println("PASS  " + name); }
        else { failed++; System.out.println("FAIL  " + name); }
    }

    public static void main(String[] args) throws Exception {
        unitParseSetCookie();

        String base = System.getProperty("serverBase", "https://rss.nuacho.top");
        ServerApiClient client = new ServerApiClient(base, "NuachoRSS-JVM-test/1.3");
        String email = "apkv13test-" + System.currentTimeMillis() + "@example.com";
        String password = "TestPass123!";

        // 1. Регистрация
        ServerApiClient.Result r = client.request("POST", "/api/auth/register",
                "{\"email\":\"" + email + "\",\"password\":\"" + password + "\"}");
        check(r.status == 200, "register -> 200 (получено " + r.status + ": " + text(r.body) + ")");
        check(!client.getSessionCookie().isEmpty(), "session cookie captured after register");

        // 2. /api/me — сессия живая
        r = client.request("GET", "/api/me", null);
        check(r.status == 200 && text(r.body).contains(email), "me -> 200 с email");

        // 3. Добавление источника с папкой (кириллица в теле — проверка UTF-8)
        r = client.request("POST", "/api/sources",
                "{\"url\":\"https://example.com/feed.xml\",\"name\":\"Тестовый поток\",\"folder\":\"Тест/Подтест\"}");
        check(r.status == 200, "add source -> 200 (получено " + r.status + ": " + text(r.body) + ")");

        // 4. Состояние содержит источник и папку
        r = client.request("GET", "/api/state", null);
        String state = text(r.body);
        check(r.status == 200 && state.contains("example.com/feed.xml"), "state содержит источник");
        check(state.contains("Тест/Подтест"), "state содержит папку (UTF-8)");

        // 5. История прочтения
        r = client.request("POST", "/api/seen",
                "{\"url\":\"https://example.com/feed.xml\",\"links\":[\"https://example.com/a\",\"https://example.com/b\"]}");
        check(r.status == 200, "seen -> 200");

        // 6. Удаление источника
        r = client.request("DELETE", "/api/sources?url=" + java.net.URLEncoder.encode("https://example.com/feed.xml", "UTF-8"), null);
        check(r.status == 200, "delete source -> 200 (получено " + r.status + ")");

        // 7. Выход: cookie гасится, /api/me больше не авторизует
        r = client.request("POST", "/api/auth/logout", null);
        check(r.status == 200, "logout -> 200");
        check(client.getSessionCookie().isEmpty(), "session cookie cleared after logout");
        r = client.request("GET", "/api/me", null);
        check(r.status == 401, "me после logout -> 401 (получено " + r.status + ")");

        // 8. Неверный пароль — 4xx, сессия не появляется
        ServerApiClient client2 = new ServerApiClient(base, "NuachoRSS-JVM-test/1.3");
        r = client2.request("POST", "/api/auth/login",
                "{\"email\":\"" + email + "\",\"password\":\"wrong-password\"}");
        check(r.status == 400 || r.status == 401 || r.status == 429, "wrong password -> 4xx (получено " + r.status + ")");
        check(client2.getSessionCookie().isEmpty(), "cookie не установлена при неверном пароле");

        System.out.println();
        System.out.println("Итого: PASS=" + passed + " FAIL=" + failed);
        System.out.println("TEST_USER=" + email); // для очистки на сервере
        if (failed > 0) System.exit(1);
    }

    /** Юнит-проверка разбора Set-Cookie (без сети). */
    static void unitParseSetCookie() {
        check("token123".equals(ServerApiClient.parseSetCookieSession(
                "rss_sess=token123; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure")), "parse: обычный Set-Cookie");
        check("".equals(ServerApiClient.parseSetCookieSession("rss_sess=; Path=/; Max-Age=0")), "parse: гашение cookie");
        check(ServerApiClient.parseSetCookieSession("other=1; Path=/") == null, "parse: чужая cookie -> null");
        check(ServerApiClient.parseSetCookieSession(null) == null, "parse: null -> null");
    }

    static String text(byte[] body) {
        try { return new String(body, "UTF-8"); } catch (Exception e) { return "<bytes>"; }
    }
}
