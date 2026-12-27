package es.alexcloudweb.nocturne.media;

import static org.junit.Assert.assertEquals;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import org.junit.Test;

/** Names: a..z are songs of the album, q* queued by the user, r* added by Autoplay. */
public class PlayOrderTest {
    private static PlayOrder queue(int index, String... uids) {
        List<PlayOrder.Entry> entries = new ArrayList<>();
        for (String uid : uids) entries.add(new PlayOrder.Entry(uid, uid.startsWith("q"), uid.startsWith("r"), -1));
        return new PlayOrder(entries, index);
    }

    private static List<String> uids(PlayOrder o) {
        List<String> out = new ArrayList<>();
        for (PlayOrder.Entry e : o.entries) out.add(e.uid);
        return out;
    }

    @Test
    public void newSongsGoAfterTheCurrentOneOrAfterTheQueuedOnes() {
        PlayOrder o = queue(1, "a", "b", "q1", "q2", "c");
        assertEquals(2, o.insertAt(true));
        assertEquals(4, o.insertAt(false));
        assertEquals(1, queue(0, "a").insertAt(false));
    }

    @Test
    public void shufflingKeepsTheCurrentSongAndTheQueuedOnes() {
        PlayOrder o = queue(1, "a", "b", "q1", "c", "d", "e", "r1").shuffled(true, new Random(3));
        assertEquals(0, o.index);
        assertEquals(Arrays.asList("b", "q1"), uids(o).subList(0, 2));
        assertEquals("r1", uids(o).get(6));
        List<String> rest = new ArrayList<>(uids(o).subList(2, 6));
        Collections.sort(rest);
        assertEquals(Arrays.asList("a", "c", "d", "e"), rest);
    }

    @Test
    public void unshufflingGivesTheAlbumBackFromTheCurrentSong() {
        PlayOrder o = queue(1, "a", "b", "q1", "c", "d", "e", "r1").shuffled(true, new Random(3)).shuffled(false, null);
        assertEquals(Arrays.asList("a", "b", "q1", "c", "d", "e", "r1"), uids(o));
        assertEquals(1, o.index);
        for (PlayOrder.Entry e : o.entries) assertEquals(-1, e.place);
    }

    @Test
    public void unshufflingWhileAQueuedSongPlaysGoesOnAfterTheLastAlbumSong() {
        List<PlayOrder.Entry> entries = new ArrayList<>();
        entries.add(new PlayOrder.Entry("b", false, false, 1));
        entries.add(new PlayOrder.Entry("q1", true, false, -1));
        entries.add(new PlayOrder.Entry("d", false, false, 3));
        entries.add(new PlayOrder.Entry("a", false, false, 0));
        entries.add(new PlayOrder.Entry("c", false, false, 2));
        PlayOrder o = new PlayOrder(entries, 1).shuffled(false, null);
        assertEquals(Arrays.asList("a", "b", "q1", "c", "d"), uids(o));
        assertEquals(2, o.index);
    }

    @Test
    public void unshufflingAQueueShuffledElsewhereKeepsItsOrder() {
        PlayOrder o = queue(1, "a", "c", "b").shuffled(false, null);
        assertEquals(Arrays.asList("a", "c", "b"), uids(o));
        assertEquals(1, o.index);
    }
}
