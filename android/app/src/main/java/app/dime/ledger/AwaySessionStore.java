package app.dime.ledger;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.SystemClock;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.security.KeyStore;
import java.util.Set;
import java.util.HashSet;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Only the current slot is eligible for short task restoration. Pending slots are logout-only. */
final class AwaySessionStore {
    private static final String CURRENT = "session";
    private static final String PENDING = "logout.";
    private final String keyAlias;
    private final Context context;
    private final SharedPreferences prefs;
    private final KeyStore keys;

    AwaySessionStore(Context context) throws Exception {
        this(context, "dime_away_session", "dime.task.session.v2");
        if (!prefs.contains("format")) {
            commit(prefs.edit().clear().putInt("format", 2));
            if (keys.containsAlias("dime.task.session.v1")) keys.deleteEntry("dime.task.session.v1");
        }
    }
    AwaySessionStore(Context context, String name, String keyAlias) throws Exception {
        this.context = context;
        this.keyAlias = keyAlias;
        prefs = context.getSharedPreferences(name, Context.MODE_PRIVATE);
        keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
    }

    private static void commit(SharedPreferences.Editor editor) {
        if (!editor.commit()) throw new IllegalStateException("Could not persist Dime session state");
    }

    private SecretKey encryptionKey() throws Exception {
        if (!keys.containsAlias(keyAlias)) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            generator.generateKey();
        }
        return (SecretKey) keys.getKey(keyAlias, null);
    }

    private String seal(byte[] token) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, encryptionKey());
        return Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + "."
            + Base64.encodeToString(cipher.doFinal(token), Base64.NO_WRAP);
        }
    void save(byte[] token, byte[] ticket) throws Exception { save(token, ticket, true); }
    void save(byte[] token, byte[] ticket, boolean passwordVerified) throws Exception {
        commit(prefs.edit().putString(CURRENT, seal(token)).putString("ticket", seal(ticket)).putBoolean("passwordVerified", passwordVerified)
            .remove("manualLock").remove("awayElapsed").remove("awayBoot"));
    }

    private byte[] open(String slot) throws Exception {
        String blob = prefs.getString(slot, null);
        if (blob == null) return null;
        String[] parts = blob.split("\\.", 2);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, (SecretKey) keys.getKey(keyAlias, null),
            new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
        return cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP));
    }

    boolean exists() { return prefs.contains("ticket"); }
    boolean manuallyLocked() { return prefs.getBoolean("manualLock", false); }
    boolean passwordVerified() { return prefs.getBoolean("passwordVerified", false); }
    void manualLock() {
        commit(prefs.edit().remove(CURRENT).putBoolean("manualLock", true).remove("passwordVerified"));
    }

    void resumeAfterBiometric(byte[] verified) throws Exception {
        commit(prefs.edit().putString(CURRENT, seal(verified)).remove("manualLock"));
    }

    void markAway(boolean cold) {
        // Only a process that has accepted a foreground session can start a new interval.
        if (cold || !exists() || prefs.contains("awayElapsed")) return;
        commit(prefs.edit().putLong("awayElapsed", SystemClock.elapsedRealtime()).putInt("awayBoot", boot()));
    }
    private int boot() { return Settings.Global.getInt(context.getContentResolver(), Settings.Global.BOOT_COUNT, -1); }
    long awayElapsed() { return prefs.getLong("awayElapsed", -1); }
    boolean canResume(long returnElapsed) { return AwayPolicy.canResume(awayElapsed(), prefs.getInt("awayBoot", -1), returnElapsed, boot()); }
    byte[] restore(long returnElapsed) throws Exception { return canResume(returnElapsed) && !manuallyLocked() ? open(CURRENT) : null; }
    void markForeground() { commit(prefs.edit().remove("awayElapsed").remove("awayBoot")); }

    private SharedPreferences.Editor removeCurrent() {
        return prefs.edit().remove(CURRENT).remove("ticket").remove("manualLock").remove("passwordVerified").remove("awayElapsed").remove("awayBoot");
    }
    void discard() { commit(removeCurrent()); }
    String queueLogout() {
        String blob = prefs.getString("ticket", null);
        if (blob == null) return null;
        String id = PENDING + UUID.randomUUID();
        commit(removeCurrent().putString(id, blob));
        return id;
    }
    String queueRejectedSession(byte[] ticket) throws Exception {
        String id = PENDING + UUID.randomUUID();
        commit(prefs.edit().putString(id, seal(ticket)));
        return id;
    }
    Set<String> pending() {
        Set<String> pending = new HashSet<>();
        for (String id : prefs.getAll().keySet()) if (id.startsWith(PENDING)) pending.add(id);
        return pending;
    }
    byte[] forLogout(String id) throws Exception {
        if (!id.startsWith(PENDING)) throw new IllegalArgumentException("Invalid revocation");
        return open(id);
    }
    void completed(String id) { commit(prefs.edit().remove(id)); }
}
