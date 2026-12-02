package app.dime.ledger;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.biometric.BiometricManager;
import android.security.keystore.KeyInfo;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.PrivateKey;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

@RunWith(AndroidJUnit4.class)
public class DeviceIdentityTest {
    @Test public void enrollmentSurvivesSessionRetirementAndRequiresPerUseBiometric() throws Exception {
        var context=InstrumentationRegistry.getInstrumentation().getTargetContext();
        assumeTrue(BiometricManager.from(context).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)==BiometricManager.BIOMETRIC_SUCCESS);
        DeviceIdentity device=new DeviceIdentity(context);
        try {
            device.create();
            device.enrolled("disposable-test-device");
            AwaySessionStore session=new AwaySessionStore(context,"device_identity_test_session","device.identity.test.session");
            session.save(new byte[]{1},new byte[]{2});
            session.queueLogout();
            assertTrue(new DeviceIdentity(context).enabled());
            KeyStore store=KeyStore.getInstance("AndroidKeyStore"); store.load(null);
            PrivateKey key=(PrivateKey)store.getKey("dime.device.signing.v1",null);
            assertNull(key.getEncoded());
            KeyInfo info=KeyFactory.getInstance(key.getAlgorithm(),"AndroidKeyStore").getKeySpec(key,KeyInfo.class);
            assertTrue(info.isUserAuthenticationRequired());
            assertTrue(info.isInvalidatedByBiometricEnrollment());
            assertTrue(info.getUserAuthenticationValidityDurationSeconds()<=0);
            var signer=device.signer();
            try { signer.update(new byte[]{1}); signer.sign(); fail("Signing without a biometric must fail"); }
            catch (java.security.SignatureException expected) { }
        } finally {device.clear();}
    }
}
