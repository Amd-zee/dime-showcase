package app.dime.ledger;

/** Android elapsedRealtime includes deep sleep and starts over on every boot. */
final class AwayPolicy {
    static final long LIMIT_MS = 60_000;

    static long coldReturn(long visibleAt, long launchUptime, long forkUptime, long requestedUptime,
                           long startedUptime, long requestedElapsed) {
        if (launchUptime < 0 || launchUptime > requestedUptime || requestedUptime > forkUptime
            || forkUptime > startedUptime || requestedElapsed < 0 || requestedElapsed > visibleAt) return visibleAt;
        // Use the later process request, already on the same sleep-inclusive clock as departure.
        return requestedElapsed;
    }

    static boolean canResume(long awayElapsed, int awayBoot, long nowElapsed, int currentBoot) {
        return awayElapsed >= 0 && awayBoot >= 0 && awayBoot == currentBoot
            && nowElapsed >= awayElapsed && nowElapsed - awayElapsed < LIMIT_MS;
    }
}
