package es.alexcloudweb.nocturne.media;

import androidx.annotation.Nullable;

/** How one song gives way to the next: the same rules as the app's {@code automix.ts}. Times in milliseconds. */
final class MixPlan {
    private static final double MAX_STRETCH = 0.06;
    private static final double MIN_MIX_MS = 3000;
    private static final double MAX_MIX_MS = 12_000;
    private static final double PLAIN_MIX_MS = 2500;
    private static final long MIN_SONG_MS = 30_000;

    /** Where the outgoing song starts to fade. */
    final long at;
    /** Where the incoming song starts. */
    final long startAt;
    final long length;
    /** Speed of the incoming song during the mix, so that both beat together. */
    final double rate;
    /** Time between beats of the outgoing song when they beat together, else 0. */
    final double beat;

    private MixPlan(double at, double startAt, double length, double rate, double beat) {
        this.at = Math.round(at);
        this.startAt = Math.round(startAt);
        this.length = Math.round(length);
        this.rate = rate;
        this.beat = beat;
    }

    /** null when it is not known how they sound, or they are too short to overlap. */
    @Nullable
    static MixPlan of(@Nullable SongFacts a, @Nullable SongFacts b) {
        if (a == null || b == null || a.continuesIn(b)) return null;
        if (a.end < MIN_SONG_MS || b.end - b.start < MIN_SONG_MS) return null;
        long ending = a.end - a.outro;
        if (a.bpm > 0 && b.bpm > 0) {
            double rate = tempoRatio(a.bpm, b.bpm);
            if (Math.abs(rate - 1) <= MAX_STRETCH) {
                double beat = 60_000 / a.bpm;
                boolean clash = !a.key.isEmpty() && !b.key.isEmpty() && keySteps(a.key, b.key) > 1;
                double beats = clash ? 4 : ending >= 16 * beat ? 16 : ending >= 6 * beat ? 8 : 4;
                while (beats * beat > MAX_MIX_MS) beats /= 2;
                while (beats * beat < MIN_MIX_MS) beats *= 2;
                double length = beats * beat;
                return new MixPlan(Math.min(a.beatOut, a.end) - length, b.beatIn, length, rate, beat);
            }
        }
        double length = Math.min(PLAIN_MIX_MS, Math.max(1000, ending > 0 ? ending : PLAIN_MIX_MS));
        return new MixPlan(a.end - length, b.start, length, 1, 0);
    }

    /** Steps between two keys in the wheel DJs use: 0 or 1 sound well together. */
    static int keySteps(String a, String b) {
        try {
            int around = Math.abs(Integer.parseInt(a.substring(0, a.length() - 1)) - Integer.parseInt(b.substring(0, b.length() - 1))) % 12;
            return Math.min(around, 12 - around) + (a.charAt(a.length() - 1) == b.charAt(b.length() - 1) ? 0 : 1);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    /** What {@code b} has to be sped up to beat with {@code a}; half and double time are the same beat. */
    static double tempoRatio(double a, double b) {
        return a / (b * Math.pow(2, Math.round(Math.log(a / b) / Math.log(2))));
    }

    /** What the incoming song has to gain (positive) or lose to beat with the outgoing one, {@code elapsed} into the mix. */
    double beatError(double elapsed, double position) {
        double own = beat * rate;
        if (own <= 0) return 0;
        double off = (elapsed * rate - (position - startAt)) % own;
        return off > own / 2 ? off - own : off < -own / 2 ? off + own : off;
    }
}
