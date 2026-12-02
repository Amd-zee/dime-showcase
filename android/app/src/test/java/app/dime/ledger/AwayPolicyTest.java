package app.dime.ledger;

import org.junit.Test;
import static org.junit.Assert.*;

public class AwayPolicyTest {
    private static final long LEFT_AT = 1_234_000;
    private static final int BOOT = 32;

    @Test public void coldLauncherStartupTimeDoesNotExtendTheAwayInterval() {
        long callback = LEFT_AT + 62_000;
        for (long away : new long[] {59_999, 60_000}) {
            long returned = AwayPolicy.coldReturn(callback, 400, 430, 410, 450, LEFT_AT + away);
            assertEquals(LEFT_AT + away, returned);
            assertEquals(away < 60_000, AwayPolicy.canResume(LEFT_AT, BOOT, returned, BOOT));
        }
    }
    @Test public void unrelatedColdStartRecordsUseVisibleCallbackTime() {
        assertEquals(900, AwayPolicy.coldReturn(900, 100, 120, 500, 550, 600));
        assertEquals(900, AwayPolicy.coldReturn(900, 510, 520, 500, 550, 600));
        assertEquals(900, AwayPolicy.coldReturn(900, 490, 580, 500, 550, 600));
        assertEquals(900, AwayPolicy.coldReturn(900, 490, 520, 500, 550, 950));
    }

    @Test public void resumeAt59SecondsRetainsSession() {
        assertTrue(AwayPolicy.canResume(LEFT_AT, BOOT, LEFT_AT + 59_000, BOOT));
        assertTrue(AwayPolicy.canResume(LEFT_AT, BOOT, LEFT_AT + 59_999, BOOT));
    }
    @Test public void resumeAt60SecondsExpiresInclusively() {
        assertFalse(AwayPolicy.canResume(LEFT_AT, BOOT, LEFT_AT + 60_000, BOOT));
        assertFalse(AwayPolicy.canResume(LEFT_AT, BOOT, LEFT_AT + 60_001, BOOT));
    }
    @Test public void uptimeFromAnotherBootCannotRestore() {
        assertFalse(AwayPolicy.canResume(LEFT_AT, BOOT, LEFT_AT + 59_000, BOOT + 1));
        assertFalse(AwayPolicy.canResume(LEFT_AT, BOOT, LEFT_AT - 1, BOOT));
    }
    @Test public void missingAwayOrBootMarkerFailsClosed() {
        assertFalse(AwayPolicy.canResume(-1, BOOT, 15_000, BOOT));
        assertFalse(AwayPolicy.canResume(0, -1, 15_000, -1));
    }
}
