package es.alexcloudweb.nocturne.media;

import android.os.Handler;
import androidx.annotation.Nullable;
import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.ExoPlayer;

/**
 * The automatic mix. The service's player keeps the queue and is the only one the rest of the app knows: when the
 * mix starts, a second player takes over the end of the song and the main one moves on to the next.
 *
 * <p>The second player starts a little earlier, silent, and is brought in step with the main one, so the change of
 * hands is not heard. Whenever something is not as expected the mix is dropped and the songs just follow each other.
 * Main thread only.
 */
@OptIn(markerClass = UnstableApi.class)
final class SongMixer {
    interface Host {
        /** The plan for the song that sounds and the next one, or null when they should not be mixed. */
        @Nullable
        MixPlan plan();

        /** Volume of a song, before any fade. */
        float volumeOf(MediaItem item);

        /** {@link #fade()} changed. */
        void volumeChanged();

        ExoPlayer newPlayer();
    }

    private enum Stage { IDLE, ARMED, SYNC, HANDOVER, MIXING, SETTLING }

    private static final long PREPARE_MS = 12_000;
    /** How long before the mix the second player starts, silent. */
    private static final long LEAD_MS = 2500;
    private static final long MEASURE_MS = 500;
    private static final long CORRECT_MS = 600;
    /** Out of step by more than this, the change of hands would be heard. */
    private static final long MAX_GAP_MS = 40;
    private static final long STEP_MS = 40;
    private static final int SETTLE_STEPS = 4;

    private final Handler main;
    private final ExoPlayer player;
    private final Host host;
    @Nullable private ExoPlayer tail;
    private Stage stage = Stage.IDLE;
    @Nullable private MixPlan plan;
    @Nullable private MediaItem from;
    private String toUid = "";
    private float fade = 1;
    /** How far into the mix the incoming song was first heard; negative while it is not. */
    private long heardAt = -1;
    private boolean aligned;
    private int settled;

    private final Runnable begin = this::begin;
    private final Runnable measure = this::measure;
    private final Runnable inStep = this::inStep;
    private final Runnable handOver = this::handOver;
    private final Runnable moveOn = this::moveOn;
    private final Runnable step = this::step;
    private final Runnable ownSpeed = this::ownSpeed;
    private final Runnable settle = this::settle;

    SongMixer(Handler main, ExoPlayer player, Host host) {
        this.main = main;
        this.player = player;
        this.host = host;
    }

    /** What the main player's volume is multiplied by. */
    float fade() {
        return fade;
    }

    /** About once a second while a song sounds. */
    void tick() {
        if (stage != Stage.IDLE && stage != Stage.ARMED) return;
        MixPlan p = player.isPlaying() ? host.plan() : null;
        int next = player.getNextMediaItemIndex();
        MediaItem cur = player.getCurrentMediaItem();
        if (p == null || next == C.INDEX_UNSET || cur == null) {
            cancel();
            return;
        }
        long left = p.at - LEAD_MS - player.getCurrentPosition();
        if (left < 0 || left > PREPARE_MS) {
            cancel();
            return;
        }
        String uid = player.getMediaItemAt(next).mediaId;
        boolean same = stage == Stage.ARMED && plan != null && plan.at == p.at && from != null && from.mediaId.equals(cur.mediaId) && toUid.equals(uid);
        if (!same) {
            cancel();
            plan = p;
            from = cur;
            toUid = uid;
            stage = Stage.ARMED;
            if (tail == null) tail = host.newPlayer();
            tail.setVolume(0);
            tail.setPlayWhenReady(false);
            tail.setPlaybackSpeed(1);
            tail.setMediaItem(cur, p.at - LEAD_MS);
            tail.prepare();
        }
        main.removeCallbacks(begin);
        main.postDelayed(begin, left);
    }

    /** The main player is on another song: expected only when it was moved from here. */
    void songChanged(@Nullable MediaItem item) {
        if (stage == Stage.IDLE) return;
        boolean ours = stage == Stage.MIXING && item != null && item.mediaId.equals(toUid);
        if (!ours) cancel();
    }

    /** Paused, moved by the user, failed, turned off. */
    void cancel() {
        if (stage == Stage.IDLE) return;
        stage = Stage.IDLE;
        for (Runnable r : new Runnable[] {begin, measure, inStep, handOver, moveOn, step, ownSpeed, settle}) main.removeCallbacks(r);
        plan = null;
        from = null;
        toUid = "";
        silenceTail();
        setSpeed(1);
        setFade(1);
    }

    void release() {
        cancel();
        ExoPlayer t = tail;
        tail = null;
        if (t != null) t.release();
    }

    private void begin() {
        ExoPlayer t = tail;
        if (stage != Stage.ARMED || t == null || plan == null) return;
        long off = player.getCurrentPosition() - (plan.at - LEAD_MS);
        if (!player.isPlaying() || t.getPlaybackState() != Player.STATE_READY || Math.abs(off) > 300) {
            cancel();
            return;
        }
        stage = Stage.SYNC;
        t.setPlayWhenReady(true);
        main.postDelayed(measure, MEASURE_MS);
    }

    /** Starting took it an unknown while: makes up for it. */
    private void measure() {
        ExoPlayer t = tail;
        if (t == null || plan == null) return;
        long behind = player.getCurrentPosition() - t.getCurrentPosition();
        if (!t.isPlaying() || Math.abs(behind) > CORRECT_MS / 2) {
            cancel();
            return;
        }
        if (Math.abs(behind) > 4) {
            t.setPlaybackSpeed(1 + (float) behind / CORRECT_MS);
            main.postDelayed(inStep, CORRECT_MS);
        }
        main.postDelayed(handOver, Math.max(CORRECT_MS, plan.at - player.getCurrentPosition()));
    }

    private void inStep() {
        if (tail != null) tail.setPlaybackSpeed(1);
    }

    private void handOver() {
        ExoPlayer t = tail;
        if (t == null || plan == null || from == null) return;
        long at = player.getCurrentPosition();
        int next = player.getNextMediaItemIndex();
        // The queue may have changed since: whatever comes next now was not planned for.
        boolean asPlanned = next != C.INDEX_UNSET && player.getMediaItemAt(next).mediaId.equals(toUid) && host.plan() != null;
        if (!asPlanned || !player.isPlaying() || !t.isPlaying() || Math.abs(at - plan.at) > 300 || Math.abs(at - t.getCurrentPosition()) > MAX_GAP_MS) {
            cancel();
            return;
        }
        stage = Stage.HANDOVER;
        t.setVolume(host.volumeOf(from) / 2);
        setFade(0.5f);
        main.postDelayed(moveOn, STEP_MS / 2);
    }

    private void moveOn() {
        ExoPlayer t = tail;
        int next = player.getNextMediaItemIndex();
        if (t == null || plan == null || from == null || next == C.INDEX_UNSET) {
            cancel();
            return;
        }
        t.setVolume(host.volumeOf(from));
        setFade(0);
        stage = Stage.MIXING;
        heardAt = -1;
        aligned = false;
        setSpeed((float) plan.rate);
        player.seekTo(next, plan.startAt);
        main.postDelayed(step, STEP_MS);
    }

    private void step() {
        ExoPlayer t = tail;
        if (stage != Stage.MIXING || t == null || plan == null || from == null) return;
        long elapsed = Math.max(0, t.getCurrentPosition() - plan.at);
        if (elapsed >= plan.length || !t.isPlaying()) {
            finish();
            return;
        }
        if (heardAt < 0 && player.isPlaying()) heardAt = elapsed;
        t.setVolume(host.volumeOf(from) * (float) Math.cos(Math.PI / 2 * elapsed / plan.length));
        if (heardAt >= 0) {
            setFade((float) Math.sin(Math.PI / 2 * (elapsed - heardAt) / Math.max(1, plan.length - heardAt)));
            // Its first moments don't tell its position well.
            if (!aligned && elapsed - heardAt >= 300) align(elapsed);
        }
        main.postDelayed(step, STEP_MS);
    }

    private void align(long elapsed) {
        aligned = true;
        if (plan == null) return;
        double error = plan.beatError(elapsed, player.getCurrentPosition());
        if (Math.abs(error) < 10) return;
        long time = Math.min(1000, plan.length / 4);
        setSpeed((float) (plan.rate * (1 + Math.max(-0.25, Math.min(0.25, error / time)))));
        main.postDelayed(ownSpeed, time);
    }

    private void ownSpeed() {
        if (plan != null) setSpeed((float) plan.rate);
    }

    private void finish() {
        main.removeCallbacks(ownSpeed);
        silenceTail();
        setFade(1);
        stage = Stage.SETTLING;
        settled = 0;
        settle();
    }

    /** Back to the song's own speed, little by little. */
    private void settle() {
        if (stage != Stage.SETTLING || plan == null) return;
        settled++;
        if (settled >= SETTLE_STEPS || plan.rate == 1) {
            cancel();
            return;
        }
        setSpeed((float) (plan.rate + (1 - plan.rate) * settled / SETTLE_STEPS));
        main.postDelayed(settle, 1000);
    }

    private void silenceTail() {
        ExoPlayer t = tail;
        if (t == null) return;
        t.setVolume(0);
        t.stop();
        t.clearMediaItems();
    }

    private void setSpeed(float speed) {
        if (player.getPlaybackParameters().speed != speed) player.setPlaybackSpeed(speed);
    }

    private void setFade(float f) {
        fade = f;
        host.volumeChanged();
    }
}
