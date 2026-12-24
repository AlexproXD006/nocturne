package es.alexcloudweb.nocturne.media;

import androidx.annotation.Nullable;
import org.json.JSONException;
import org.json.JSONObject;

/** How a song sounds, as the server heard it, and its place in its album. Times in milliseconds. */
final class SongFacts {
    /** Decibels that bring it to the common volume. */
    final double gain;
    final long start;
    final long end;
    final long outro;
    /** 0 when it is not certain; then neither are the beats. */
    final double bpm;
    final long beatIn;
    final long beatOut;
    /** Camelot ("8A"), or empty. */
    final String key;
    private final String albumId;
    private final int trackNumber;
    private final int discNumber;
    private final JSONObject sound;

    private SongFacts(JSONObject sound, String albumId, int trackNumber, int discNumber) {
        this.sound = sound;
        gain = sound.optDouble("gain", 0);
        start = sound.optLong("start", 0);
        end = sound.optLong("end", 0);
        outro = sound.optLong("outro", end);
        bpm = sound.has("beatIn") && sound.has("beatOut") ? sound.optDouble("bpm", 0) : 0;
        beatIn = sound.optLong("beatIn", 0);
        beatOut = sound.optLong("beatOut", 0);
        key = sound.optString("key", "");
        this.albumId = albumId;
        this.trackNumber = trackNumber;
        this.discNumber = discNumber;
    }

    /** From the {@code mix} of a queue entry: {@code {sound, albumId, trackNumber, discNumber}}. */
    @Nullable
    static SongFacts fromMix(@Nullable JSONObject o) {
        JSONObject sound = o == null ? null : o.optJSONObject("sound");
        return sound == null ? null : new SongFacts(sound, o.optString("albumId", ""), o.optInt("trackNumber", 0), o.optInt("discNumber", 0));
    }

    /** From a song as the server sends it. */
    @Nullable
    static SongFacts fromTrack(@Nullable JSONObject track) {
        JSONObject sound = track == null ? null : track.optJSONObject("sound");
        if (sound == null) return null;
        JSONObject album = track.optJSONObject("album");
        return new SongFacts(sound, album == null ? "" : album.optString("id", ""), track.optInt("trackNumber", 0), track.optInt("discNumber", 0));
    }

    SongFacts withSound(JSONObject fresher) {
        return new SongFacts(fresher, albumId, trackNumber, discNumber);
    }

    JSONObject toMix() throws JSONException {
        return new JSONObject().put("sound", sound).put("albumId", albumId).put("trackNumber", trackNumber).put("discNumber", discNumber);
    }

    /** An album played in order already flows as its author wanted. */
    boolean continuesIn(SongFacts next) {
        return !albumId.isEmpty() && albumId.equals(next.albumId) && trackNumber > 0 && next.trackNumber == trackNumber + 1 && next.discNumber == discNumber;
    }
}
