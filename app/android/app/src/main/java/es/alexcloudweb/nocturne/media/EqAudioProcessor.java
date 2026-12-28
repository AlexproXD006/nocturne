package es.alexcloudweb.nocturne.media;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.BaseAudioProcessor;
import androidx.media3.common.util.UnstableApi;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Media3 {@link AudioProcessor} running the 10-band equalizer ({@link EqDsp}) inside the service's
 * {@code DefaultAudioSink}, so it works with the app closed and in Android Auto.
 *
 * <p>Conservative by design (a bad format negotiation breaks playback): it only handles 16-bit PCM and float
 * PCM and outputs <b>the same encoding it receives</b>; anything else makes it inactive (pure passthrough).
 * Math is done in float internally; {@code queueInput} never throws (on any problem the input is copied through).
 *
 * <p>It is active with every format it can handle, <b>also while the equalizer is off or flat</b>, when it copies the
 * bytes as they are. The sink only looks at who is active when it is flushed, and there is no way to ask for that:
 * ExoPlayer ignores a seek to where it already is, and songs of one format follow each other without a flush. One
 * that came in only when it was needed would not be heard until the player was created again.
 */
@OptIn(markerClass = UnstableApi.class)
public final class EqAudioProcessor extends BaseAudioProcessor {
    private static final int CHUNK_FRAMES = 256;

    private final EqDsp dsp = new EqDsp();
    /** There is something to do; if not, once the last change has faded, the bytes are copied. */
    private volatile boolean wanted = false;
    private int encoding = C.ENCODING_INVALID;
    private int channels = 2;
    private float[] scratch = new float[CHUNK_FRAMES * 2];

    /** Thread-safe: callable from any thread while audio is playing. */
    public void setState(EqPrefs.State s) {
        EqDsp.Params p = s == null ? EqDsp.Params.FLAT : new EqDsp.Params(s.enabled, s.preampDb, s.gains);
        dsp.setTarget(p);
        wanted = p.enabled && (p.preampDb != 0 || anyGain(p.gains));
    }

    private static boolean anyGain(double[] g) {
        for (double v : g) if (v != 0) return true;
        return false;
    }

    @Override
    protected AudioFormat onConfigure(AudioFormat input) {
        int enc = input.encoding;
        if ((enc != C.ENCODING_PCM_16BIT && enc != C.ENCODING_PCM_FLOAT) || input.channelCount < 1 || input.channelCount > 8 || input.sampleRate <= 0) {
            return AudioFormat.NOT_SET; // unknown layout: leave the audio alone
        }
        encoding = enc;
        channels = input.channelCount;
        scratch = new float[CHUNK_FRAMES * channels];
        dsp.configure(input.sampleRate, channels);
        return input; // same encoding, rate and channels out as in
    }

    @Override
    public void queueInput(ByteBuffer in) {
        if (!in.hasRemaining()) return; // the pipeline asks with an empty buffer, which may be the very one of the output
        final int start = in.position();
        try {
            if (wanted || !dsp.isPassthrough()) process(in);
            else copy(in);
        } catch (RuntimeException e) {
            // Never break playback: pass the bytes through untouched.
            in.position(start);
            copy(in);
        }
    }

    private void copy(ByteBuffer in) {
        ByteBuffer out = replaceOutputBuffer(in.remaining());
        out.put(in);
        out.flip();
    }

    private void process(ByteBuffer in) {
        final boolean is16 = encoding == C.ENCODING_PCM_16BIT;
        final int bytesPer = is16 ? 2 : 4;
        final int frameBytes = bytesPer * channels;
        final int frames = in.remaining() / frameBytes;
        final int total = in.remaining();
        ByteBuffer out = replaceOutputBuffer(total).order(ByteOrder.nativeOrder());
        ByteBuffer src = in.order(ByteOrder.nativeOrder());
        int done = 0;
        while (done < frames) {
            int n = Math.min(CHUNK_FRAMES, frames - done);
            int samples = n * channels;
            for (int i = 0; i < samples; i++) scratch[i] = is16 ? src.getShort() * (1f / 32768f) : src.getFloat();
            dsp.process(scratch, 0, n);
            for (int i = 0; i < samples; i++) {
                float v = scratch[i];
                if (is16) {
                    int q = Math.round(v * 32768f);
                    out.putShort((short) (q > 32767 ? 32767 : (q < -32768 ? -32768 : q)));
                } else {
                    out.putFloat(v);
                }
            }
            done += n;
        }
        while (src.hasRemaining()) out.put(src.get()); // trailing partial frame, if any
        out.flip();
    }

    @Override
    protected void onFlush() {
        dsp.resetState();
    }

    @Override
    protected void onReset() {
        dsp.resetState();
        encoding = C.ENCODING_INVALID;
    }
}
