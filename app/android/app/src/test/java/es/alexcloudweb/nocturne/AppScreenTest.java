package es.alexcloudweb.nocturne;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class AppScreenTest {
    @Test
    public void asksForTheFastestUpTo240() {
        assertEquals(120f, AppScreen.fastest(new float[] {60f, 120f, 90f}), 0);
        assertEquals(240f, AppScreen.fastest(new float[] {60f, 240f, 480f}), 0);
        assertEquals(119.88f, AppScreen.fastest(new float[] {59.94f, 119.88f}), 0);
    }

    @Test
    public void aScreenOf60HasNoPreference() {
        assertEquals(0f, AppScreen.fastest(new float[] {60f, 60.000004f, 48f, 0f}), 0);
        assertEquals(0f, AppScreen.fastest(new float[] {}), 0);
    }
}
