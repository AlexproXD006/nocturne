package es.alexcloudweb.nocturne.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ConnectRuleTest {
    private final ConnectRule rule = new ConnectRule();

    @Test
    public void theScreenAnswersOnlyWhileInFrontAndUpToDate() {
        rule.player(true, true, 1);
        rule.screen(true);
        assertTrue(rule.playerAnswers());
        rule.screenReady();
        assertTrue(rule.screenAnswers());
        assertFalse(rule.playerAnswers());
        rule.screen(false);
        assertTrue(rule.playerAnswers());
        rule.screenReady(); // late: it had already left
        assertFalse(rule.screenAnswers());
    }

    @Test
    public void closingTheAppWhileItPlaysKeepsThePhoneReachable() {
        rule.screen(true);
        rule.player(true, true, 1000);
        rule.screen(false);
        assertTrue(rule.reachable(1000 + 100 * ConnectRule.KEEP_MS));
        assertEquals(0, rule.keptFor(2000));
    }

    @Test
    public void afterPausingItIsKeptForAWhile() {
        rule.player(true, true, 1000);
        rule.player(true, false, 5000);
        rule.player(true, false, 9000); // more news while paused do not extend it
        assertTrue(rule.reachable(5000 + ConnectRule.KEEP_MS - 1));
        assertEquals(1, rule.keptFor(5000 + ConnectRule.KEEP_MS - 1));
        assertFalse(rule.reachable(5000 + ConnectRule.KEEP_MS));
        assertFalse(rule.worthRegistering());
    }

    @Test
    public void withoutPlayerOnlyTheScreenMakesItReachable() {
        assertFalse(rule.reachable(1));
        rule.screen(true);
        assertTrue(rule.reachable(1));
        rule.player(true, true, 1);
        rule.player(false, false, 2);
        rule.screen(false);
        assertFalse(rule.reachable(3));
    }
}
