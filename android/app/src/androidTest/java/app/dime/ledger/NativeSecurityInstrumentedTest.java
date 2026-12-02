package app.dime.ledger;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;
import android.security.keystore.UserNotAuthenticatedException;
import androidx.biometric.BiometricManager;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.security.KeyStore;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

@RunWith(AndroidJUnit4.class)
public class NativeSecurityInstrumentedTest {
    @Test public void bridgeOnlyLoadsBundledDocumentsAndResources() {
        assertTrue(BundledContent.allowed(android.net.Uri.parse("https://localhost/"),true));
        assertTrue(BundledContent.allowed(android.net.Uri.parse("https://localhost/assets/index-1.js"),false));
        assertFalse(BundledContent.allowed(android.net.Uri.parse("https://localhost/assets/index-1.js"),true));
        assertFalse(BundledContent.allowed(android.net.Uri.parse("https://example.org/"),true));
        assertFalse(BundledContent.allowed(android.net.Uri.parse("file:///index.html"),true));
        assertFalse(BundledContent.allowed(android.net.Uri.parse("https://localhost/_capacitor_file_/document"),false));
    }
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final String alias = "dime.instrumentation.test.key";

    @Test public void appIdentityAndBackupPolicy() {
        assertEquals("app.dime.ledger", context.getPackageName());
        assertEquals(0, context.getApplicationInfo().flags & ApplicationInfo.FLAG_ALLOW_BACKUP);
        assertEquals("http://127.0.0.1:3400", ApiPolicy.origin(BuildConfig.DIME_API_URL, BuildConfig.DEBUG));
    }
    @Test public void emptyVaultDoesNotStoreCredentials() throws Exception {
        SessionVault vault = new SessionVault(context, alias, "dime_test_vault");
        vault.clear(); assertFalse(vault.enabled());
        assertTrue(context.getSharedPreferences("dime_test_vault", Context.MODE_PRIVATE).getAll().isEmpty());
    }
    @Test public void keyRequiresPerUseStrongBiometricsAndInvalidatesOnEnrollment() throws Exception {
        assumeTrue(BiometricManager.from(context).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS);
        SessionVault vault = new SessionVault(context, alias, "dime_test_vault");
        try {
            vault.beginEnable();
            KeyStore store = KeyStore.getInstance("AndroidKeyStore"); store.load(null);
            SecretKey key = (SecretKey) store.getKey(alias, null);
            KeyInfo info = (KeyInfo) SecretKeyFactory.getInstance(key.getAlgorithm(), "AndroidKeyStore").getKeySpec(key, KeyInfo.class);
            assertTrue(info.isUserAuthenticationRequired());
            assertEquals(-1, info.getUserAuthenticationValidityDurationSeconds());
            assertTrue(info.isInvalidatedByBiometricEnrollment());
            if (android.os.Build.VERSION.SDK_INT >= 30) assertEquals(KeyProperties.AUTH_BIOMETRIC_STRONG, info.getUserAuthenticationType());
        } finally { vault.clear(); }
    }
    @Test public void unauthenticatedCipherCannotPersistTheCredential() throws Exception {
        assumeTrue(BiometricManager.from(context).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS);
        SessionVault vault = new SessionVault(context, alias, "dime_test_vault");
        try {
            javax.crypto.Cipher cipher = vault.beginEnable();
            Exception rejected = assertThrows(Exception.class, () -> vault.finishEnable(cipher, "test-only-session".getBytes(java.nio.charset.StandardCharsets.UTF_8)));
            boolean authenticationFailure = false;
            for (Throwable cause = rejected; cause != null; cause = cause.getCause()) {
                if (cause instanceof UserNotAuthenticatedException || String.valueOf(cause.getMessage()).toLowerCase(java.util.Locale.ROOT).contains("auth")) authenticationFailure = true;
            }
            assertTrue("Cipher must reject the missing biometric authorization", authenticationFailure);
            assertFalse(vault.enabled());
        } finally { vault.clear(); }
    }
}
