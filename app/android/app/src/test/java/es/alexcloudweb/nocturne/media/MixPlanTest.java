package es.alexcloudweb.nocturne.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

/** The same cases as the app's automix.test.ts: both must mix alike. */
public class MixPlanTest {
    /** 200 s at 96 BPM (625 ms a beat), ending on its own over the last {@code ending} ms. */
    private static JSONObject sound(long ending) throws JSONException {
        return new JSONObject().put("gain", -5).put("start", 500).put("end", 200_000).put("outro", 200_000 - ending)
            .put("bpm", 96).put("beatIn", 750).put("beatOut", 199_500).put("key", "8A");
    }

    private static SongFacts song(JSONObject sound) throws JSONException {
        return SongFacts.fromMix(new JSONObject().put("sound", sound));
    }

    @Test
    public void keysAndTempos() {
        assertEquals(0, MixPlan.keySteps("8A", "8A"));
        assertEquals(1, MixPlan.keySteps("12A", "1A"));
        assertEquals(1, MixPlan.keySteps("8A", "8B"));
        assertEquals(2, MixPlan.keySteps("8A", "9B"));
        assertEquals(6, MixPlan.keySteps("1A", "7A"));
        assertEquals(1, MixPlan.tempoRatio(96, 192), 1e-9);
        assertEquals(1, MixPlan.tempoRatio(180, 90), 1e-9);
        assertEquals(1.0417, MixPlan.tempoRatio(100, 96), 1e-3);
    }

    @Test
    public void beatsTogetherOverAWholeNumberOfBeats() throws JSONException {
        MixPlan p = MixPlan.of(song(sound(12_000)), song(sound(0).put("bpm", 100).put("key", "9A")));
        assertNotNull(p);
        assertEquals(10_000, p.length);
        assertEquals(189_500, p.at);
        assertEquals(750, p.startAt);
        assertEquals(0.96, p.rate, 1e-9);
        assertEquals(625, p.beat, 1e-9);
    }

    @Test
    public void shorterWhenItDoesNotFadeOrIsOutOfTune() throws JSONException {
        assertEquals(5000, MixPlan.of(song(sound(5000)), song(sound(0))).length);
        assertEquals(5000, MixPlan.of(song(sound(0)), song(sound(0))).length);
        assertEquals(5000, MixPlan.of(song(sound(12_000)), song(sound(0).put("key", "2B"))).length);
    }

    @Test
    public void crossesQuicklyWhenTheyDoNotMatch() throws JSONException {
        SongFacts last = song(sound(0).put("end", 195_000).put("outro", 190_000));
        JSONObject unsure = sound(0);
        unsure.remove("bpm");
        for (JSONObject next : new JSONObject[] {sound(0).put("bpm", 120), unsure}) {
            MixPlan p = MixPlan.of(last, song(next));
            assertNotNull(p);
            assertEquals(192_500, p.at);
            assertEquals(500, p.startAt);
            assertEquals(2500, p.length);
            assertEquals(1, p.rate, 0);
            assertEquals(0, p.beat, 0);
        }
    }

    @Test
    public void notWhenUnknownTooShortOrAnAlbumInOrder() throws JSONException {
        assertNull(MixPlan.of(null, song(sound(0))));
        assertNull(MixPlan.of(song(sound(0)), null));
        assertNull(MixPlan.of(song(sound(0).put("end", 20_000)), song(sound(0))));
        SongFacts[] album = new SongFacts[3];
        for (int i = 0; i < 3; i++) {
            album[i] = SongFacts.fromTrack(new JSONObject().put("sound", sound(0)).put("album", new JSONObject().put("id", "al")).put("trackNumber", i + 1).put("discNumber", 1));
        }
        assertNull(MixPlan.of(album[0], album[1]));
        assertNotNull(MixPlan.of(album[0], album[2]));
        assertNull(MixPlan.of(SongFacts.fromMix(album[0].toMix()), album[1]));
    }

    @Test
    public void saysWhatToGainByTheNearestWay() throws JSONException {
        MixPlan p = MixPlan.of(song(sound(12_000)), song(sound(0).put("bpm", 100)));
        assertEquals(0, p.beatError(2000, 750 + 1920), 1e-6);
        assertEquals(0, p.beatError(2000, 750 + 1920 - 600), 1e-6);
        assertEquals(80, p.beatError(2000, 750 + 1920 - 80), 1e-6);
        assertEquals(-80, p.beatError(2000, 750 + 1920 + 80), 1e-6);
        assertEquals(-100, p.beatError(2000, 750 + 1920 - 500), 1e-6);
    }
}
