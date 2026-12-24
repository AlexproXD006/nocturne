package es.alexcloudweb.nocturne.media;

import androidx.annotation.Nullable;

/**
 * Who receives the events: the screen that is alive.
 *
 * <p>Android may create the new screen before it destroys the old one, so a screen that goes away only
 * leaves the slot when it still holds it. Otherwise it would silence the one that replaced it.
 */
final class SinkSlot<T> {
    @Nullable private volatile T current;

    synchronized void take(T sink) {
        current = sink;
    }

    /** True when {@code sink} held the slot, which is now empty. */
    synchronized boolean leave(T sink) {
        if (current != sink) return false;
        current = null;
        return true;
    }

    @Nullable
    T get() {
        return current;
    }
}
