package es.alexcloudweb.nocturne.media;

import android.content.Context;
import android.content.SharedPreferences;

/** "Same volume" and "Automatic mix", remembered for a service started before the WebView said anything. */
final class SoundPrefs {
    private static final String PREFS = "nocturne_native_prefs";

    final boolean levelling;
    final boolean automix;

    SoundPrefs(boolean levelling, boolean automix) {
        this.levelling = levelling;
        this.automix = automix;
    }

    static SoundPrefs load(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return new SoundPrefs(p.getBoolean("levelling", true), p.getBoolean("automix", false));
    }

    static void save(Context ctx, SoundPrefs s) {
        if (ctx == null) return;
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean("levelling", s.levelling).putBoolean("automix", s.automix).apply();
    }
}
