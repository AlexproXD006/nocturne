package es.alexcloudweb.nocturne.media;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Random;

/**
 * The app's two-part queue (queue.ts), for the changes made while its screen is closed: after the song that
 * plays come the ones the user queued, then the rest of the album or playlist, then Autoplay's.
 */
final class PlayOrder {
    /** A song of the queue. */
    static final class Entry {
        final String uid;
        /** Queued by the user. */
        final boolean queued;
        /** Added by Autoplay. */
        final boolean autoplay;
        /** Place in the album or playlist before shuffling it, -1 when it isn't shuffled. */
        final int place;

        Entry(String uid, boolean queued, boolean autoplay, int place) {
            this.uid = uid;
            this.queued = queued;
            this.autoplay = autoplay;
            this.place = place;
        }

        private boolean extra() {
            return queued || autoplay;
        }

        private Entry at(int newPlace) {
            return newPlace == place ? this : new Entry(uid, queued, autoplay, newPlace);
        }
    }

    final List<Entry> entries;
    final int index;

    PlayOrder(List<Entry> entries, int index) {
        this.entries = entries;
        this.index = index;
    }

    /** Where new songs go: right after the current one, or after those already queued. */
    int insertAt(boolean next) {
        int at = Math.min(index + 1, entries.size());
        if (!next) while (at < entries.size() && entries.get(at).queued) at++;
        return at;
    }

    PlayOrder shuffled(boolean on, Random random) {
        if (index < 0 || index >= entries.size()) return this;
        return on ? shuffle(random) : unshuffle();
    }

    private List<Entry> queuedNext() {
        return entries.subList(index + 1, insertAt(false));
    }

    private List<Entry> autoplayNext() {
        List<Entry> out = new ArrayList<>();
        for (Entry e : entries.subList(index + 1, entries.size())) if (e.autoplay) out.add(e);
        return out;
    }

    private PlayOrder shuffle(Random random) {
        Entry cur = entries.get(index);
        List<Entry> rest = new ArrayList<>();
        int place = 0;
        for (Entry e : entries) {
            if (e.extra()) continue;
            Entry placed = e.at(place++);
            if (e == cur) cur = placed;
            else rest.add(placed);
        }
        Collections.shuffle(rest, random);
        List<Entry> out = new ArrayList<>();
        out.add(cur);
        out.addAll(queuedNext());
        out.addAll(rest);
        out.addAll(autoplayNext());
        return new PlayOrder(out, 0);
    }

    private PlayOrder unshuffle() {
        Entry cur = entries.get(index);
        List<Entry> ordered = new ArrayList<>();
        for (Entry e : entries) if (!e.extra()) ordered.add(e);
        Collections.sort(ordered, (a, b) -> Integer.compare(a.place, b.place));
        // Playing a queued song: the album or playlist goes on after the last one of its songs that played.
        Entry anchor = cur;
        for (int i = index - 1; i >= 0 && anchor.extra(); i--) anchor = entries.get(i);
        int split = anchor.extra() ? 0 : ordered.indexOf(anchor) + 1;
        List<Entry> out = new ArrayList<>();
        for (Entry e : ordered.subList(0, split)) out.add(e.at(-1));
        if (cur.extra()) out.add(cur);
        int newIndex = out.size() - 1;
        out.addAll(queuedNext());
        for (Entry e : ordered.subList(split, ordered.size())) out.add(e.at(-1));
        out.addAll(autoplayNext());
        return new PlayOrder(out, newIndex);
    }
}
