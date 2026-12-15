package es.alexcloudweb.nocturne.widget;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class WidgetRendererLayoutTest {
    @Test
    public void lyricsWidgetPicksItsLayoutsBySize() {
        assertEquals(WidgetRenderer.Layout.LYRICS, WidgetRenderer.pick(WidgetRenderer.Kind.LYRICS, 0, 0));
        assertEquals(WidgetRenderer.Layout.LYRICS, WidgetRenderer.pick(WidgetRenderer.Kind.LYRICS, 300, 250));
        assertEquals(WidgetRenderer.Layout.LYRICS_COMPACT, WidgetRenderer.pick(WidgetRenderer.Kind.LYRICS, 300, 120));
        for (WidgetRenderer.Layout l : WidgetRenderer.layoutsOf(WidgetRenderer.Kind.LYRICS)) {
            assertTrue(l.lines);
            assertTrue(l.lyric);
            assertFalse(l.queue);
        }
        for (WidgetRenderer.Kind k : new WidgetRenderer.Kind[] {WidgetRenderer.Kind.SMALL, WidgetRenderer.Kind.MEDIUM, WidgetRenderer.Kind.LARGE}) {
            for (WidgetRenderer.Layout l : WidgetRenderer.layoutsOf(k)) assertFalse(l.lines);
        }
    }

    @Test
    public void everyKindHasAProvider() {
        for (WidgetRenderer.Kind k : WidgetRenderer.Kind.values()) assertTrue(WidgetUpdater.providerOf(k) != null);
        assertEquals(LyricsWidgetProvider.class, WidgetUpdater.providerOf(WidgetRenderer.Kind.LYRICS));
    }
}
