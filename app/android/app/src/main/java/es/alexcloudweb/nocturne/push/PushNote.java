package es.alexcloudweb.nocturne.push;

import androidx.annotation.Nullable;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/** What the server sends when a friend writes: {@code {type: "message", from, title, body}}. */
final class PushNote {
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]{1,64}");
    private static final int MAX = 400;

    final String from, title, body;

    private PushNote(String from, String title, String body) {
        this.from = from;
        this.title = title;
        this.body = body;
    }

    static boolean isId(@Nullable String id) {
        return id != null && ID.matcher(id).matches();
    }

    private static String text(JSONObject o, String key) {
        String s = o.optString(key, "").trim();
        if (s.length() <= MAX) return s;
        return s.substring(0, Character.isHighSurrogate(s.charAt(MAX - 1)) ? MAX - 1 : MAX);
    }

    /** Null for anything this version does not know how to show. */
    @Nullable
    static PushNote parse(byte[] json) {
        try {
            JSONObject o = new JSONObject(new String(json, StandardCharsets.UTF_8));
            String from = o.optString("from", "");
            PushNote n = new PushNote(from, text(o, "title"), text(o, "body"));
            return "message".equals(o.optString("type")) && isId(from) && !n.title.isEmpty() && !n.body.isEmpty() ? n : null;
        } catch (JSONException e) {
            return null;
        }
    }
}
