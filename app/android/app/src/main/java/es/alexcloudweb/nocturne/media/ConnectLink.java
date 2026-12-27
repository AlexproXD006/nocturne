package es.alexcloudweb.nocturne.media;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import androidx.annotation.MainThread;
import androidx.annotation.Nullable;
import es.alexcloudweb.nocturne.diag.AppLog;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * This phone in Nocturne Connect: the one connection that brings the commands of the other devices, and the
 * reports of what plays here while the app is not on screen.
 *
 * <p>It lives here and not in the WebView, which Android freezes in the background and destroys when the app is
 * closed while the music goes on. {@link ConnectRule} says who answers. Everything runs on the main thread
 * except the network.
 */
final class ConnectLink {
    private static final String TAG = "NocturneConnect";
    private static final String PREFS = "nocturne_connect";
    private static final String PATH = "/v1/connect/sessions";
    private static final long REPORT_MS = 20_000;
    /** Changes that come together are told once. */
    private static final long GATHER_MS = 120;
    private static final long[] RETRY_MS = {1000, 2000, 4000, 8000, 15_000, 30_000};

    /** The player, which answers with the app closed. */
    interface Player {
        /** What plays, as the other devices understand it; null when there is nothing. */
        @Nullable
        JSONObject connectState();

        void connectCommand(String kind, JSONObject payload);
    }

    private static ConnectLink instance;

    @MainThread
    static ConnectLink get(Context ctx) {
        if (instance == null) instance = new ConnectLink(ctx.getApplicationContext());
        return instance;
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService net = Executors.newSingleThreadExecutor();
    private final NocturneApi api;
    private final SharedPreferences prefs;
    private final ConnectRule rule = new ConnectRule();
    private final Runnable review = this::review;
    private final Runnable report = this::sendReport;

    @Nullable private Player player;
    @Nullable private Stream stream;
    private String sessionId = "";
    private boolean registering;
    private String reported = "";
    private long reportedAt;
    private double volume = 1;
    private boolean muted;
    /** Another device changed the volume while the screen was not looking. */
    private boolean volumeChanged;

    private ConnectLink(Context app) {
        api = NocturneApi.get(app);
        prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // ---- From the screen --------------------------------------------------------------------------

    void screen(boolean front) {
        rule.screen(front);
        review();
        if (!front) changed();
    }

    /** The session the player kept alive while the app was closed, for the screen to go on with it. */
    JSONObject current() throws JSONException {
        JSONObject o = new JSONObject().put("id", sessionId);
        if (volumeChanged) o.put("volume", volume).put("muted", muted);
        return o;
    }

    /** The screen is up to date and answers from now on. */
    void attach(String id, String name, String platform) {
        volumeChanged = false;
        prefs.edit().putString("name", name).putString("platform", platform).apply();
        use(id);
        rule.screenReady();
        review();
    }

    /** Signed out, or a server without Connect. */
    void detach() {
        prefs.edit().clear().apply();
        use("");
        rule.screen(false);
        review();
    }

    void setVolume(double level, boolean silent) {
        volume = Math.min(1, Math.max(0, level));
        muted = silent;
    }

    double volume() {
        return volume;
    }

    boolean muted() {
        return muted;
    }

    // ---- From the player --------------------------------------------------------------------------

    void setPlayer(@Nullable Player p) {
        player = p;
        if (p == null) rule.player(false, false, now());
        review();
    }

    /** Something the other devices show has changed. */
    void changed() {
        if (!rule.playerAnswers()) return;
        main.removeCallbacks(report);
        main.postDelayed(report, GATHER_MS);
    }

    void playing(boolean active) {
        rule.player(player != null, active, now());
        review();
    }

    void tick() {
        if (rule.playerAnswers() && now() - reportedAt >= REPORT_MS) {
            reported = "";
            sendReport();
        }
    }

    /** The network came back or is another one: the old connection may be dead without saying so. */
    void networkBack() {
        Stream s = stream;
        if (s != null) s.again();
    }

    /** Volume set from another device; the screen takes it when it comes back. */
    void remoteVolume(double level, boolean silent) {
        setVolume(level, silent);
        volumeChanged = true;
    }

    // ---- Connection -------------------------------------------------------------------------------

    private static long now() {
        return SystemClock.elapsedRealtime();
    }

    private void use(String id) {
        if (id.equals(sessionId)) return;
        sessionId = id;
        reported = "";
    }

    /** Opens or closes the connection as the situation asks. */
    private void review() {
        main.removeCallbacks(review);
        boolean wanted = rule.reachable(now()) && api.hasSession();
        if (wanted && sessionId.isEmpty() && rule.worthRegistering()) register();
        Stream s = stream;
        if (s != null && (!wanted || !s.id.equals(sessionId))) {
            stream = null;
            s.close();
        }
        if (wanted && stream == null && !sessionId.isEmpty()) {
            stream = new Stream(sessionId);
            stream.start();
        }
        long left = rule.keptFor(now());
        if (left > 0) main.postDelayed(review, left + 50);
    }

    /** The music was started without opening the app, or the server forgot this phone. */
    private void register() {
        String name = prefs.getString("name", "");
        if (name.isEmpty() || registering) return;
        registering = true;
        net.execute(() -> {
            String id = "";
            try {
                JSONObject body = new JSONObject().put("name", name).put("platform", prefs.getString("platform", "android")).put("controllable", true);
                JSONObject res = api.request("POST", PATH, body);
                id = res == null ? "" : res.optString("id", "");
            } catch (IOException | JSONException | RuntimeException e) {
                AppLog.w(TAG, "could not register: " + e.getClass().getSimpleName());
            }
            final String got = id;
            main.post(() -> {
                registering = false;
                // The screen may have registered meanwhile; an unused session goes away by itself.
                if (got.isEmpty() || !sessionId.isEmpty() || !prefs.contains("name")) return;
                use(got);
                review();
                changed();
            });
        });
    }

    private void forgotten(String id) {
        if (!id.equals(sessionId)) return;
        if (rule.screenAnswers()) {
            tellScreen("{\"type\":\"closed\"}");
            return;
        }
        use("");
        review();
    }

    private void sendReport() {
        main.removeCallbacks(report);
        Player p = player;
        String id = sessionId;
        if (p == null || id.isEmpty() || !rule.playerAnswers() || !rule.reachable(now())) return;
        JSONObject state = p.connectState();
        if (state == null) return;
        String text = state.toString();
        if (text.equals(reported)) return;
        reported = text;
        reportedAt = now();
        net.execute(() -> {
            try {
                state.put("updatedAt", System.currentTimeMillis());
                api.request("PUT", PATH + "/" + NocturneApi.pathId(id) + "/state", new JSONObject().put("state", state));
            } catch (NocturneApi.HttpException e) {
                if (e.status == 404) main.post(() -> forgotten(id));
            } catch (IOException | JSONException | RuntimeException e) {
                main.post(() -> reported = "");
            }
        });
    }

    private void received(Stream from, String text) {
        if (from != stream) return;
        JSONObject event;
        try {
            event = new JSONObject(text);
        } catch (JSONException e) {
            return;
        }
        String type = event.optString("type", "");
        if ("closed".equals(type)) {
            forgotten(from.id);
        } else if ("command".equals(type) && !rule.screenAnswers()) {
            Player p = player;
            JSONObject payload = event.optJSONObject("payload");
            if (p == null) return;
            p.connectCommand(event.optString("kind", ""), payload == null ? new JSONObject() : payload);
            changed();
        } else if (!from.id.equals(event.optString("sessionId", ""))) {
            tellScreen(text);
        }
    }

    private static void tellScreen(String event) {
        try {
            EventHub.emit(new JSONObject().put("type", "connect").put("event", new JSONObject(event)));
        } catch (JSONException ignored) {
            /* never */
        }
    }

    /** One connection to the server, opened again whenever it drops. */
    private final class Stream implements Runnable {
        final String id;
        private final Object lock = new Object();
        private volatile boolean closed;
        @Nullable private volatile HttpURLConnection connection;
        private boolean woken;
        private int failures;
        private String lastEventId = "";

        Stream(String id) {
            this.id = id;
        }

        void start() {
            Thread t = new Thread(this, "nocturne-connect");
            t.setDaemon(true);
            t.start();
        }

        void close() {
            closed = true;
            again();
        }

        /** Connects now: drops the connection there is, or stops waiting for its turn. */
        void again() {
            synchronized (lock) {
                woken = true;
                lock.notifyAll();
            }
            HttpURLConnection c = connection;
            // Closing a socket counts as network use, and it may wait for whoever is reading from it.
            if (c != null) new Thread(c::disconnect, "nocturne-connect-close").start();
        }

        @Override
        public void run() {
            while (!closed) {
                try {
                    listen();
                } catch (NocturneApi.AuthException e) {
                    return;
                } catch (NocturneApi.HttpException e) {
                    if (e.status == 404) {
                        main.post(() -> forgotten(id));
                        return;
                    }
                } catch (IOException | RuntimeException e) {
                    /* tried again below */
                }
                if (!closed) rest(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
            }
        }

        private void listen() throws IOException {
            HttpURLConnection c = api.openEvents(PATH + "/" + NocturneApi.pathId(id) + "/events", lastEventId);
            connection = c;
            try (InputStream in = c.getInputStream()) {
                if (closed) return;
                failures = 0;
                EventStream.read(in, new EventStream.Listener() {
                    @Override
                    public void onId(String number) {
                        lastEventId = number;
                    }

                    @Override
                    public void onData(String data) {
                        main.post(() -> received(Stream.this, data));
                    }
                });
            } finally {
                connection = null;
                c.disconnect();
            }
        }

        private void rest(long ms) {
            long until = SystemClock.elapsedRealtime() + ms;
            synchronized (lock) {
                while (!woken) {
                    long left = until - SystemClock.elapsedRealtime();
                    if (left <= 0) break;
                    try {
                        lock.wait(left);
                    } catch (InterruptedException e) {
                        closed = true;
                        return;
                    }
                }
                woken = false;
            }
        }
    }
}
