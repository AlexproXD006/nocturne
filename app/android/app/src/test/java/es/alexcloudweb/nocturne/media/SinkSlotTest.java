package es.alexcloudweb.nocturne.media;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class SinkSlotTest {
    private final SinkSlot<Object> slot = new SinkSlot<>();
    private final Object oldScreen = new Object();
    private final Object newScreen = new Object();

    @Test
    public void aScreenDestroyedLateDoesNotSilenceTheNewOne() {
        slot.take(oldScreen);
        slot.take(newScreen);
        assertFalse(slot.leave(oldScreen));
        assertSame(newScreen, slot.get());
    }

    @Test
    public void theLastScreenLeavesNobodyListening() {
        slot.take(oldScreen);
        assertTrue(slot.leave(oldScreen));
        assertNull(slot.get());
        slot.take(newScreen);
        assertSame(newScreen, slot.get());
    }
}
