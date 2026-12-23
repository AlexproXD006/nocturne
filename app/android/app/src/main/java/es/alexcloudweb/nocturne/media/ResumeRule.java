package es.alexcloudweb.nocturne.media;

import androidx.annotation.Nullable;
import androidx.media3.common.PlaybackException;

/** When a song that stopped for lack of connection may be started again on its own. Times in ms. */
final class ResumeRule {
    static final long WINDOW_MS = 10 * 60_000;
    private static final long[] DELAYS_MS = {2_000, 5_000, 15_000, 30_000, 60_000};

    /** Queue uid of the song waiting for the network, null when nothing is. */
    @Nullable private String uid;
    private long failedAt;
    private int attempts;
    private boolean attempting;

    /** The server cannot be reached: worth waiting out. Anything else is the song's fault. */
    static boolean isConnectionError(int errorCode, int httpStatus) {
        if (httpStatus != 0) {
            // Timeouts, throttling and gateways with nothing behind them (520-527: Cloudflare).
            return httpStatus == 408 || httpStatus == 429 || (httpStatus >= 502 && httpStatus <= 504) || (httpStatus >= 520 && httpStatus <= 527);
        }
        return errorCode == PlaybackException.ERROR_CODE_IO_UNSPECIFIED
            || errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED
            || errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT;
    }

    /** The song that was playing stopped for lack of connection. */
    void failed(String songUid, long now) {
        uid = songUid;
        failedAt = now;
        attempts = 0;
        attempting = false;
    }

    /** Delay before the next attempt, or -1 when there must be none. */
    long nextDelayMs(String currentUid, boolean playWhenReady, boolean remote, long now) {
        if (uid == null || !uid.equals(currentUid) || !playWhenReady || remote) return -1;
        if (expired(now)) return -1;
        return DELAYS_MS[Math.min(attempts, DELAYS_MS.length - 1)];
    }

    /** True when a song has been waiting for the whole window. */
    boolean expired(long now) {
        return uid != null && now - failedAt >= WINDOW_MS;
    }

    /** A network is back: start again with the short delays, inside the same window. */
    void networkBack() {
        attempts = 0;
    }

    void attemptStarted() {
        attempts++;
        attempting = true;
    }

    /** The player failed: true when it was one of our attempts. */
    boolean attemptFailed() {
        boolean was = attempting;
        attempting = false;
        return was;
    }

    void songChanged(String currentUid) {
        if (uid != null && !uid.equals(currentUid)) cancel();
    }

    /** Playing again, or somebody paused: nothing left to resume. */
    void cancel() {
        uid = null;
        attempts = 0;
        attempting = false;
    }
}
