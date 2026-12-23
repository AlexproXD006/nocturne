package es.alexcloudweb.nocturne.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import androidx.media3.common.PlaybackException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class ResumeRuleTest {
    private static ResumeRule failedAtZero() {
        ResumeRule r = new ResumeRule();
        r.failed("u1", 0);
        return r;
    }

    @Test
    public void retriesOnlyInsideTheWindow() {
        ResumeRule r = failedAtZero();
        assertEquals(2_000, r.nextDelayMs("u1", true, false, ResumeRule.WINDOW_MS - 1));
        assertEquals(-1, r.nextDelayMs("u1", true, false, ResumeRule.WINDOW_MS));
        assertEquals(-1, new ResumeRule().nextDelayMs("u1", true, false, 0));
    }

    @Test
    public void pauseSongChangeAndRemoteControlStopIt() {
        ResumeRule r = failedAtZero();
        assertEquals(-1, r.nextDelayMs("u1", false, false, 1));
        assertEquals(-1, r.nextDelayMs("u2", true, false, 1));
        assertEquals(-1, r.nextDelayMs("u1", true, true, 1));
        r.cancel(); // manual pause
        assertEquals(-1, r.nextDelayMs("u1", true, false, 1));

        r = failedAtZero();
        r.songChanged("u1");
        assertEquals(2_000, r.nextDelayMs("u1", true, false, 1));
        r.songChanged("u2");
        assertEquals(-1, r.nextDelayMs("u1", true, false, 1));
    }

    /** Lets every scheduled attempt fail, returning the delays used from `start`. */
    private static List<Long> failUntilGivingUp(ResumeRule r, long start) {
        List<Long> delays = new ArrayList<>();
        long now = start;
        for (long d = r.nextDelayMs("u1", true, false, now); d >= 0; d = r.nextDelayMs("u1", true, false, now)) {
            delays.add(d);
            now += d;
            r.attemptStarted();
            assertTrue(r.attemptFailed());
            assertFalse(r.attemptFailed());
        }
        return delays;
    }

    @Test
    public void delaysGrowUpToAMinuteAndRepeatUntilTheWindowEnds() {
        List<Long> delays = failUntilGivingUp(failedAtZero(), 0);
        assertEquals(Arrays.asList(2_000L, 5_000L, 15_000L, 30_000L, 60_000L), delays.subList(0, 5));
        assertTrue(delays.subList(5, delays.size()).stream().allMatch(d -> d == 60_000L));
        long total = delays.stream().mapToLong(Long::longValue).sum();
        assertTrue(total >= ResumeRule.WINDOW_MS && total - 60_000 < ResumeRule.WINDOW_MS);
    }

    @Test
    public void expiresOnlyWhileASongIsWaiting() {
        ResumeRule r = failedAtZero();
        assertFalse(r.expired(ResumeRule.WINDOW_MS - 1));
        assertTrue(r.expired(ResumeRule.WINDOW_MS));
        r.cancel();
        assertFalse(r.expired(ResumeRule.WINDOW_MS));
    }

    @Test
    public void theNetworkComingBackStartsTheDelaysAgainInTheSameWindow() {
        ResumeRule r = failedAtZero();
        for (int i = 0; i < 4; i++) r.attemptStarted();
        assertEquals(60_000, r.nextDelayMs("u1", true, false, 1));
        r.networkBack();
        assertEquals(2_000, r.nextDelayMs("u1", true, false, 1));
        assertEquals(-1, r.nextDelayMs("u1", true, false, ResumeRule.WINDOW_MS));
        r.cancel(); // it played again
        r.failed("u1", 2);
        assertEquals(2_000, r.nextDelayMs("u1", true, false, 3));
    }

    @Test
    public void onlyAnUnreachableServerIsWaitedOut() {
        for (int code : new int[] {
            PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT
        }) assertTrue(ResumeRule.isConnectionError(code, 0));
        for (int status : new int[] {408, 429, 502, 503, 504, 520, 524, 527}) {
            assertTrue(ResumeRule.isConnectionError(PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS, status));
            assertTrue(ResumeRule.isConnectionError(PlaybackException.ERROR_CODE_IO_UNSPECIFIED, status));
        }
        for (int status : new int[] {401, 403, 404, 410, 500, 501, 505, 519, 528}) {
            assertFalse(ResumeRule.isConnectionError(PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS, status));
            assertFalse(ResumeRule.isConnectionError(PlaybackException.ERROR_CODE_IO_UNSPECIFIED, status));
        }
        for (int code : new int[] {
            PlaybackException.ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE,
            PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND,
            PlaybackException.ERROR_CODE_IO_NO_PERMISSION,
            PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE,
            PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED,
            PlaybackException.ERROR_CODE_UNSPECIFIED
        }) assertFalse(ResumeRule.isConnectionError(code, 0));
    }
}
