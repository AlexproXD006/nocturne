package es.alexcloudweb.nocturne.media;

import static org.junit.Assert.assertEquals;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class EventStreamTest {
    private static List<String> read(String text) throws IOException {
        List<String> seen = new ArrayList<>();
        EventStream.read(new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8)), new EventStream.Listener() {
            @Override
            public void onId(String id) {
                seen.add("id " + id);
            }

            @Override
            public void onData(String data) {
                seen.add(data);
            }
        });
        return seen;
    }

    @Test
    public void readsNumbersAndDataAndSkipsTheRest() throws IOException {
        assertEquals(
            Arrays.asList("id 7", "id 8", "{\"kind\":\"canción\"}", "{\"type\":\"state\"}"),
            read(": connected\n\nid: 7\n\n: ping\n\nid: 8\ndata: {\"kind\":\"canción\"}\n\ndata:{\"type\":\"state\"}\n\n"));
    }

    @Test
    public void joinsDataInSeveralLinesAndDropsAnUnfinishedEvent() throws IOException {
        assertEquals(Arrays.asList("a\nb"), read("data: a\ndata: b\n\ndata: cut"));
    }
}
