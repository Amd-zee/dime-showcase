package app.dime.ledger;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class AwaySessionStoreTest {
    private static final String STORE = "dime_test_away";
    private static final String KEY = "dime.instrumentation.away.key";
    private static final byte[] TOKEN = "instrumentation-only-credential".getBytes(StandardCharsets.UTF_8);
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private AwaySessionStore sessions;

    private AwaySessionStore reopen() throws Exception { return new AwaySessionStore(context, STORE, KEY); }
    @Before public void setup() throws Exception {
        cleanup();
        sessions = reopen();
        sessions.save(TOKEN, new byte[]{1, 2, 3});
    }
    @After public void cleanup() throws Exception {
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().clear().commit();
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        if (keys.containsAlias(KEY)) keys.deleteEntry(KEY);
    }
    @Test public void reopenedStoreRestoresAt59AndRejectsAt60() throws Exception {
        sessions.markAway(false);
        long left = sessions.awayElapsed();
        AwaySessionStore reopened = reopen();
        assertArrayEquals(TOKEN, reopened.restore(left + 59_000));
        assertNull(reopened.restore(left + 60_000));
        assertFalse(context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getAll().toString()
            .contains(new String(TOKEN, StandardCharsets.UTF_8)));
    }
    @Test public void repeatedPauseKeepsFirstTimestampAndReturnClearsIt() throws Exception {
        sessions.markAway(false);
        long left = sessions.awayElapsed();
        sessions.markAway(false);
        assertEquals(left, sessions.awayElapsed());
        sessions.markForeground();
        assertEquals(-1, sessions.awayElapsed());
        assertNull(reopen().restore(left + 1000));
    }
    @Test public void manualLockCannotBeBypassedByRelaunch() throws Exception {
        sessions.manualLock();
        assertFalse(context.getSharedPreferences(STORE, Context.MODE_PRIVATE).contains("session"));
        sessions.markAway(false);
        assertNull(reopen().restore(sessions.awayElapsed() + 1000));
    }
    @Test public void pendingRevocationSurvivesRestartButCannotRestore() throws Exception {
        sessions.markAway(false);
        long left = sessions.awayElapsed();
        String id = sessions.queueLogout();
        AwaySessionStore reopened = reopen();
        assertFalse(reopened.exists());
        assertNull(reopened.restore(left + 1000));
        assertTrue(reopened.pending().contains(id));
        assertArrayEquals(new byte[]{1, 2, 3}, reopened.forLogout(id));
        reopened.save(TOKEN, new byte[]{4});
        reopened.completed(id);
        assertTrue(reopen().pending().isEmpty());
        assertTrue(reopen().exists());
    }
    @Test public void coldActivityPausedBehindKeyguardCannotMintAnAwayMarker() throws Exception {
        AwaySessionStore cold = reopen();
        cold.markAway(true);
        assertEquals(-1, cold.awayElapsed());
        assertNull(cold.restore(android.os.SystemClock.elapsedRealtime()));
    }
    @Test public void fingerprintSessionRestoreDoesNotGrantPasswordEnrollmentAuthority() throws Exception {
        sessions.save(TOKEN, new byte[]{4}, false);
        sessions.markAway(false);
        AwaySessionStore reopened = reopen();
        assertArrayEquals(TOKEN, reopened.restore(sessions.awayElapsed() + 59_999));
        assertFalse(reopened.passwordVerified());
        reopened.save(TOKEN, new byte[]{5}, true);
        assertTrue(reopen().passwordVerified());
    }
    @Test public void lateSignInQueuesLogoutOnlyWithoutReplacingNewSession() throws Exception {
        sessions.markAway(false);
        long left = sessions.awayElapsed();
        String pending = sessions.queueRejectedSession(new byte[]{9,8,7});
        AwaySessionStore reopened = reopen();
        assertArrayEquals(TOKEN,reopened.restore(left+1000));
        assertArrayEquals(new byte[]{9,8,7},reopened.forLogout(pending));
        reopened.completed(pending);
        assertArrayEquals(TOKEN,reopen().restore(left+1000));
    }
}
