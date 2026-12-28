package es.alexcloudweb.nocturne.push;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

/** Where the server has to send the messages of this phone, and who is waiting to know. */
final class PushState {
    private PushState() {}

    static final class Endpoint {
        final String url, p256dh, auth;

        Endpoint(String url, String p256dh, String auth) {
            this.url = url;
            this.p256dh = p256dh;
            this.auth = auth;
        }
    }

    interface Listener {
        /** Null: it could not be. */
        void onEndpoint(@Nullable Endpoint endpoint);
    }

    @Nullable private static Listener listener;

    static synchronized void listen(@NonNull Listener l) {
        listener = l;
    }

    /** Only if it still is that one: when the screen is made again, the new one is there before the old one goes. */
    static synchronized void unlisten(@NonNull Listener l) {
        if (listener == l) listener = null;
    }

    private static void tell(@Nullable Endpoint e) {
        Listener l;
        synchronized (PushState.class) {
            l = listener;
        }
        if (l != null) l.onEndpoint(e);
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences("nocturne_push", Context.MODE_PRIVATE);
    }

    @Nullable
    static Endpoint saved(@NonNull Context ctx) {
        SharedPreferences p = prefs(ctx);
        String url = p.getString("url", null), key = p.getString("p256dh", null), auth = p.getString("auth", null);
        return url == null || key == null || auth == null ? null : new Endpoint(url, key, auth);
    }

    static void arrived(@NonNull Context ctx, @NonNull Endpoint e) {
        prefs(ctx).edit().putString("url", e.url).putString("p256dh", e.p256dh).putString("auth", e.auth).apply();
        tell(e);
    }

    static void failed() {
        tell(null);
    }

    static void forget(@NonNull Context ctx) {
        prefs(ctx).edit().clear().apply();
    }
}
