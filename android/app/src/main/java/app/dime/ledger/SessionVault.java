package app.dime.ledger;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Persistent storage contains only AES-GCM ciphertext/IV; the key never leaves Android Keystore. */
final class SessionVault {
    private final String alias;
    private final SharedPreferences preferences;
    private final KeyStore keys;

    SessionVault(Context context) throws Exception {
        this(context, "dime.biometric.session.v1", "dime_biometric_vault");
    }
    SessionVault(Context context, String alias, String preferencesName) throws Exception {
        this.alias = alias;
        preferences = context.getSharedPreferences(preferencesName, Context.MODE_PRIVATE);
        keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
    }

    boolean enabled() {
        try { return preferences.contains("ciphertext") && preferences.contains("iv") && keys.containsAlias(alias); }
        catch (Exception ignored) { return false; }
    }

    Cipher beginEnable() throws Exception {
        clear();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec.Builder settings = new KeyGenParameterSpec.Builder(alias,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true);
        if (Build.VERSION.SDK_INT >= 30) settings.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
        else settings.setUserAuthenticationValidityDurationSeconds(-1);
        generator.init(settings.build());
        generator.generateKey();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, (SecretKey) keys.getKey(alias, null));
        return cipher;
    }

    void finishEnable(Cipher authenticatedCipher, byte[] token) throws Exception {
        byte[] encrypted = authenticatedCipher.doFinal(token);
        if (!preferences.edit().putString("ciphertext", Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .putString("iv", Base64.encodeToString(authenticatedCipher.getIV(), Base64.NO_WRAP)).commit()) {
            clear(); throw new IllegalStateException("Could not persist protected session");
        }
    }

    Cipher beginUnlock() throws Exception {
        if (!enabled()) throw new IllegalStateException("Password sign-in is required");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, (SecretKey) keys.getKey(alias, null),
            new GCMParameterSpec(128, Base64.decode(preferences.getString("iv", ""), Base64.NO_WRAP)));
        return cipher;
    }

    byte[] finishUnlock(Cipher authenticatedCipher) throws Exception {
        return authenticatedCipher.doFinal(Base64.decode(preferences.getString("ciphertext", ""), Base64.NO_WRAP));
    }

    void clear() throws Exception {
        preferences.edit().clear().commit();
        if (keys.containsAlias(alias)) keys.deleteEntry(alias);
    }
}
