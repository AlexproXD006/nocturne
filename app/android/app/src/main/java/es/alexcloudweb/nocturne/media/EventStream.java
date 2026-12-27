package es.alexcloudweb.nocturne.media;

import androidx.annotation.Nullable;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

/** Reads a text/event-stream answer. */
final class EventStream {
    interface Listener {
        /** The number of the last event seen, also told on its own when the stream opens. */
        void onId(String id);

        void onData(String data);
    }

    private static final int MAX_EVENT = 1024 * 1024;

    private EventStream() {}

    /** Returns when the server ends the stream. */
    static void read(InputStream in, Listener listener) throws IOException {
        BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
        StringBuilder data = new StringBuilder();
        String id = null;
        String line;
        while ((line = reader.readLine()) != null) {
            if (line.isEmpty()) {
                if (id != null) listener.onId(id);
                if (data.length() > 0) listener.onData(data.toString());
                id = null;
                data.setLength(0);
                continue;
            }
            String value = field(line, "data");
            if (value != null) {
                if (data.length() > 0) data.append('\n');
                data.append(value);
                if (data.length() > MAX_EVENT) throw new IOException("event too large");
                continue;
            }
            value = field(line, "id");
            if (value != null) id = value;
        }
    }

    @Nullable
    private static String field(String line, String name) {
        if (!line.startsWith(name) || line.length() <= name.length() || line.charAt(name.length()) != ':') return null;
        String value = line.substring(name.length() + 1);
        return value.startsWith(" ") ? value.substring(1) : value;
    }
}
