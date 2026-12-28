package es.alexcloudweb.nocturne.push;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class PushNoteTest {
    private static PushNote parse(String json) {
        return PushNote.parse(json.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    public void readsWhatTheServerSends() {
        PushNote n = parse("{\"type\":\"message\",\"from\":\"u_1-A\",\"title\":\" Marta \",\"body\":\"¿Vienes? 🚗\",\"tag\":\"chat:u_1-A\"}");
        assertNotNull(n);
        assertEquals("u_1-A", n.from);
        assertEquals("Marta", n.title);
        assertEquals("¿Vienes? 🚗", n.body);
    }

    @Test
    public void whatItDoesNotKnowIsNotShown() {
        assertNull(parse("not json"));
        assertNull(parse("[]"));
        assertNull(parse("{\"type\":\"other\",\"from\":\"u1\",\"title\":\"a\",\"body\":\"b\"}"));
        assertNull(parse("{\"type\":\"message\",\"from\":\"../x\",\"title\":\"a\",\"body\":\"b\"}"));
        assertNull(parse("{\"type\":\"message\",\"from\":\"u1\",\"title\":\"\",\"body\":\"b\"}"));
        assertNull(parse("{\"type\":\"message\",\"from\":\"u1\",\"title\":\"a\"}"));
    }

    @Test
    public void aLongTextIsNotCutInTheMiddleOfAnEmoji() {
        StringBuilder s = new StringBuilder();
        for (int i = 0; i < 399; i++) s.append('a');
        PushNote n = parse("{\"type\":\"message\",\"from\":\"u1\",\"title\":\"t\",\"body\":\"" + s + "🚗🚗\"}");
        assertNotNull(n);
        assertEquals(399, n.body.length());
        assertTrue(n.body.endsWith("a"));
    }
}
