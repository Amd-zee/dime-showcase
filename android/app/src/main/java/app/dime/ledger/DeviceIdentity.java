package app.dime.ledger;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.os.Build;
import android.util.Base64;
import java.security.KeyStore;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;

/** Only the enrollment ID and public key leave the per-use authenticated Keystore. */
final class DeviceIdentity {
    private static final String ALIAS = "dime.device.signing.v1";
    private final SharedPreferences prefs;
    private final KeyStore keys;
    DeviceIdentity(Context context) throws Exception {
        prefs = context.getSharedPreferences("dime_device_identity", Context.MODE_PRIVATE);
        keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
    }
    String id() { return prefs.getString("id", ""); }
    boolean enabled() { try { return !id().isEmpty() && keys.containsAlias(ALIAS); } catch (Exception e) { return false; } }
    void enrolled(String id) {
        if (!prefs.edit().putString("id", id).commit()) throw new IllegalStateException("Enrollment storage failed");
    }
    void clear() throws Exception {
        if (!prefs.edit().clear().commit()) throw new IllegalStateException("Enrollment removal failed");
        if (keys.containsAlias(ALIAS)) keys.deleteEntry(ALIAS);
    }
    void create() throws Exception {
        clear();
        KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true);
        if (Build.VERSION.SDK_INT >= 30) spec.setUserAuthenticationParameters(0,KeyProperties.AUTH_BIOMETRIC_STRONG);
        else spec.setUserAuthenticationValidityDurationSeconds(-1);
        KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC,"AndroidKeyStore");
        generator.initialize(spec.build());
        generator.generateKeyPair();
    }
    String publicKey() throws Exception { return Base64.encodeToString(keys.getCertificate(ALIAS).getPublicKey().getEncoded(),Base64.NO_WRAP); }
    Signature signer() throws Exception {
        Signature signature = Signature.getInstance("SHA256withECDSA");
        signature.initSign((PrivateKey)keys.getKey(ALIAS,null));
        return signature;
    }
}
