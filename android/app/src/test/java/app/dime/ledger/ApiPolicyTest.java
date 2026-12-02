package app.dime.ledger;
import org.junit.Test;
import static org.junit.Assert.*;

public class ApiPolicyTest {
    private final String id = "11111111-1111-4111-8111-111111111111";
    @Test public void ledgerReadsAndWritesAreScoped() {
        assertTrue(ApiPolicy.allowed("GET", "/overview")); assertFalse(ApiPolicy.allowed("POST", "/overview"));
        assertTrue(ApiPolicy.allowed("GET", "/balance")); assertTrue(ApiPolicy.allowed("GET", "/statements/2026-11"));
        assertTrue(ApiPolicy.allowed("GET", "/entries/" + id + "/history")); assertTrue(ApiPolicy.allowed("POST", "/entries/preview"));
        assertTrue(ApiPolicy.allowed("POST", "/entries")); assertTrue(ApiPolicy.allowed("PUT", "/entries/" + id));
    }
    @Test public void sessionOperationsAreScoped() {
        assertTrue(ApiPolicy.allowed("GET", "/auth/me")); assertTrue(ApiPolicy.allowed("GET", "/auth/sessions"));
        assertTrue(ApiPolicy.allowed("POST", "/auth/logout")); assertTrue(ApiPolicy.allowed("DELETE", "/auth/sessions/" + id));
    }
    @Test public void callerCannotRequestLoginOrExternalURLsThroughBearerTransport() {
        assertFalse(ApiPolicy.allowed("POST", "/auth/login")); assertFalse(ApiPolicy.allowed("GET", "https://evil.example/balance"));
        assertFalse(ApiPolicy.allowed("GET", "//evil.example/balance")); assertFalse(ApiPolicy.allowed("GET", "/balance?redirect=https://evil.example"));
    }
    @Test public void traversalAndUnsupportedMethodsAreRejected() {
        assertFalse(ApiPolicy.allowed("GET", "/entries/../auth/me")); assertFalse(ApiPolicy.allowed("DELETE", "/entries/" + id));
        assertFalse(ApiPolicy.allowed("PATCH", "/entries/" + id)); assertFalse(ApiPolicy.allowed("GET", "/entries/------------------------------------/history"));
    }
    @Test public void secureOriginsAreAllowed() { assertEquals("https://api.example", ApiPolicy.origin("https://api.example/", false)); }
    @Test public void debugAllowsOnlyLoopbackHTTP() {
        assertEquals("http://127.0.0.1:3400", ApiPolicy.origin("http://127.0.0.1:3400", true));
        assertThrows(IllegalArgumentException.class, () -> ApiPolicy.origin("http://192.168.1.5:3000", true));
    }
    @Test public void releaseRejectsAllCleartextOrigins() { assertThrows(IllegalArgumentException.class, () -> ApiPolicy.origin("http://127.0.0.1:3400", false)); }
    @Test public void credentialsPathsAndQueryStringsAreRejected() {
        for (String url : new String[]{"https://user:password@api.example", "https://api.example/path", "https://api.example?query=1", "https://api.example#fragment"}) assertThrows(IllegalArgumentException.class, () -> ApiPolicy.origin(url, false));
    }
}
