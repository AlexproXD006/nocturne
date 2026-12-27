package es.alexcloudweb.nocturne.media;

/**
 * Nocturne Connect on this phone: when it has to be reachable, and who answers.
 *
 * <p>The app's screen answers while it is in front. The rest of the time it may be closed or frozen, so the
 * player answers: as long as it plays, and for a while after it stops, so that it can be started again from
 * another device.
 */
final class ConnectRule {
    /** A little less than Android lets a paused player go on: once frozen, it could not answer. */
    static final long KEEP_MS = 9 * 60_000;

    private boolean onScreen;
    private boolean screenAnswers;
    private boolean player;
    private boolean busy;
    private long quietSince;

    /** The screen is in front, or not. It does not answer until it says it is up to date. */
    void screen(boolean front) {
        onScreen = front;
        screenAnswers = false;
    }

    void screenReady() {
        screenAnswers = onScreen;
    }

    /** {@code playing}: sounding, or controlling another device. */
    void player(boolean alive, boolean playing, long now) {
        if (busy && !playing) quietSince = now;
        player = alive;
        busy = alive && playing;
    }

    boolean screenAnswers() {
        return screenAnswers;
    }

    boolean playerAnswers() {
        return player && !screenAnswers;
    }

    boolean reachable(long now) {
        return onScreen || busy || stillKept(now);
    }

    /** Time left before it stops being reachable by itself, 0 when nothing is to happen. */
    long keptFor(long now) {
        return !onScreen && !busy && stillKept(now) ? quietSince + KEEP_MS - now : 0;
    }

    /** Worth appearing in the other devices without the app having been opened (started from the car or a widget). */
    boolean worthRegistering() {
        return busy && !onScreen;
    }

    private boolean stillKept(long now) {
        return player && quietSince > 0 && now - quietSince < KEEP_MS;
    }
}
