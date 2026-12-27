package es.alexcloudweb.nocturne.media;

import android.content.Context;
import android.net.Uri;
import es.alexcloudweb.nocturne.diag.AppLog;
import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Minimal Nocturne server client for the media service: Bearer token kept by {@link SessionKeeper}, one
 * refresh-and-retry when Nocturne rejects it, signed stream URLs cached until shortly before they expire.
 * Blocking: call off the main thread. Tokens are never logged.
 */
final class NocturneApi {
    private static final String TAG = "NocturneApi";
    private static final long EXPIRY_SKEW_MS = 30_000;
    /** The server says something every 20 s: this long without a word means the connection is dead. */
    private static final int EVENTS_SILENCE_MS = 45_000;
    private static final int MAX_BODY = 8 * 1024 * 1024;
    private static final int MAX_ERROR_BODY = 64 * 1024;

    /** There is no usable session (signed out, or closed by the server): the user has to sign in in the app. */
    static final class AuthException extends IOException {
        AuthException(String m) {
            super(m);
        }
    }

    /** A non-2xx answer. */
    static final class HttpException extends IOException {
        final int status;
        /** Machine code of Nocturne's error body, empty when something else answered. */
        final String code;
        final String reason;

        HttpException(int status, String code, String reason) {
            super("HTTP " + status);
            this.status = status;
            this.code = code;
            this.reason = reason;
        }
    }

    interface SessionListener {
        void onSessionRefreshed(NocturneAuth.Session session);
    }

    private static final class CachedUrl {
        final String url;
        final long expiresAt;

        CachedUrl(String url, long expiresAt) {
            this.url = url;
            this.expiresAt = expiresAt;
        }
    }

    private static NocturneApi instance;

    static synchronized NocturneApi get(Context ctx) {
        if (instance == null) instance = new NocturneApi(ctx.getApplicationContext());
        return instance;
    }

    private final Map<String, CachedUrl> streams = new ConcurrentHashMap<>();
    /** How they sound, the songs whose address was asked for. */
    private final Map<String, JSONObject> sounds = new ConcurrentHashMap<>();
    private final SessionKeeper keeper;
    @Nullable private volatile SessionListener listener;

    private NocturneApi(Context app) {
        keeper = new SessionKeeper(
            new SessionKeeper.Store() {
                @Nullable
                @Override
                public NocturneAuth.Session load() {
                    return NocturneAuth.load(app);
                }

                @Override
                public boolean save(@Nullable NocturneAuth.Session s) {
                    return NocturneAuth.save(app, s);
                }
            },
            NocturneApi::refreshTokens,
            new SessionKeeper.Listener() {
                @Override
                public void onRefreshed(NocturneAuth.Session s) {
                    SessionListener l = listener;
                    if (l != null) l.onSessionRefreshed(s);
                }

                @Override
                public void onEnded(String reason) {
                    streams.clear();
                    // Sent from here: the service, which sets the listener, may not be running.
                    try {
                        EventHub.emit(new JSONObject().put("type", "authEnded").put("reason", reason));
                    } catch (JSONException ignored) {
                        /* never */
                    }
                }
            }
        );
    }

    void setListener(@Nullable SessionListener l) {
        listener = l;
    }

    @Nullable
    NocturneAuth.Session session() {
        return keeper.current();
    }

    boolean hasSession() {
        return session() != null;
    }

    /** From the WebView (login / refresh / logout). */
    void setSession(@Nullable NocturneAuth.Session s) {
        NocturneAuth.Session prev = keeper.current();
        keeper.set(s);
        NocturneAuth.Session next = keeper.current();
        if (next == null || prev == null || !prev.userId.equals(next.userId) || !prev.serverUrl.equals(next.serverUrl)) streams.clear();
    }

    /** Refresh asked for by the WebView. */
    NocturneAuth.Session refreshSession() throws IOException {
        NocturneAuth.Session s = keeper.current();
        if (s == null) throw new AuthException("signed out");
        return keeper.refresh(s);
    }

    @Nullable
    String sessionEndedReason() {
        return keeper.endedReason();
    }

    private static NocturneAuth.Session refreshTokens(NocturneAuth.Session cur) throws IOException {
        JSONObject res;
        try {
            res = rawRequest("POST", cur.serverUrl, "/v1/auth/refresh", new JSONObject().put("refreshToken", cur.refreshToken), null);
        } catch (HttpException e) {
            throw refreshFailure(e);
        } catch (JSONException e) {
            throw new IOException("bad refresh request");
        }
        String access = res == null ? "" : res.optString("accessToken", "");
        String refreshToken = res == null ? "" : res.optString("refreshToken", "");
        if (access.isEmpty() || refreshToken.isEmpty()) throw new IOException("bad refresh response");
        double expiresIn = res.optDouble("expiresIn", 3600);
        long expiresAt = System.currentTimeMillis() + (long) ((expiresIn > 0 ? expiresIn : 3600) * 1000);
        return cur.withTokens(access, refreshToken, expiresAt);
    }

    /** Only Nocturne can end a session: a filter or proxy answering 4xx is just a failed request. */
    static IOException refreshFailure(HttpException e) {
        if (isSessionEnd(e.status, e.code)) return new SessionKeeper.SessionEndedException(e.reason.isEmpty() ? e.code : e.reason);
        return new IOException("refresh failed: HTTP " + e.status);
    }

    static boolean isSessionEnd(int status, String code) {
        if (status != 401) return false;
        return code.equals("token_expired") || code.equals("session_revoked") || code.equals("account_disabled") || code.equals("unauthorized");
    }

    /** A 401 that is not Nocturne's (captive portal, proxy) counts as being offline. */
    private static IOException requestFailure(HttpException e) {
        return e.status == 401 && e.code.isEmpty() ? new IOException("HTTP 401 from something else") : e;
    }

    static HttpException httpError(int status, @Nullable InputStream body) {
        String code = "";
        String reason = "";
        if (body != null) {
            try (InputStream in = body) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while (out.size() < MAX_ERROR_BODY && (n = in.read(buf, 0, Math.min(buf.length, MAX_ERROR_BODY - out.size()))) > 0) {
                    out.write(buf, 0, n);
                }
                JSONObject o = new JSONObject(out.toString("UTF-8"));
                if (o.opt("code") instanceof String) {
                    code = o.optString("code");
                    if (o.opt("reason") instanceof String) reason = o.optString("reason");
                }
            } catch (IOException | JSONException ignored) {
                /* not Nocturne's error body */
            }
        }
        return new HttpException(status, code, reason);
    }

    /** GET returning the JSON object body. */
    JSONObject getJson(String path) throws IOException {
        JSONObject o = request("GET", path, null);
        return o == null ? new JSONObject() : o;
    }

    /** Authenticated request; returns null for 204/empty. Retries once after a refresh on 401. */
    @Nullable
    JSONObject request(String method, String path, @Nullable JSONObject body) throws IOException {
        NocturneAuth.Session s = session();
        if (s == null) throw new AuthException("signed out");
        if (s.expiresAt - EXPIRY_SKEW_MS <= System.currentTimeMillis()) s = keeper.refresh(s);
        try {
            return rawRequest(method, s.serverUrl, path, body, s.accessToken);
        } catch (HttpException e) {
            if (!isSessionEnd(e.status, e.code)) throw requestFailure(e);
            s = keeper.refresh(s);
            try {
                return rawRequest(method, s.serverUrl, path, body, s.accessToken);
            } catch (HttpException again) {
                throw requestFailure(again);
            }
        }
    }

    /** Opens a text/event-stream answer; the caller reads and disconnects it. {@code lastId}: the last event it got. */
    HttpURLConnection openEvents(String path, String lastId) throws IOException {
        NocturneAuth.Session s = session();
        if (s == null) throw new AuthException("signed out");
        if (s.expiresAt - EXPIRY_SKEW_MS <= System.currentTimeMillis()) s = keeper.refresh(s);
        try {
            return connectEvents(s, path, lastId);
        } catch (HttpException e) {
            if (!isSessionEnd(e.status, e.code)) throw requestFailure(e);
            try {
                return connectEvents(keeper.refresh(s), path, lastId);
            } catch (HttpException again) {
                throw requestFailure(again);
            }
        }
    }

    private static HttpURLConnection connectEvents(NocturneAuth.Session s, String path, String lastId) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(s.serverUrl + path).openConnection();
        boolean open = false;
        try {
            c.setConnectTimeout(10_000);
            c.setReadTimeout(EVENTS_SILENCE_MS);
            c.setRequestProperty("Accept", "text/event-stream");
            c.setRequestProperty("Cache-Control", "no-cache");
            c.setRequestProperty("User-Agent", "Nocturne-Android");
            c.setRequestProperty("Authorization", "Bearer " + s.accessToken);
            if (!lastId.isEmpty()) c.setRequestProperty("Last-Event-ID", lastId);
            int status = c.getResponseCode();
            if (status != 200) throw httpError(status, c.getErrorStream());
            open = true;
            return c;
        } finally {
            if (!open) c.disconnect();
        }
    }

    /** Pre-signed audio URL for a track, cached until a minute before it expires. */
    String streamUrl(String trackId) throws IOException {
        CachedUrl c = streams.get(trackId);
        long now = System.currentTimeMillis();
        if (c != null && c.expiresAt - 60_000 > now) return c.url;
        JSONObject o = getJson("/v1/tracks/" + MediaIds.enc(trackId).replace("+", "%20") + "/stream");
        String url = o.optString("url", "");
        if (url.isEmpty()) throw new IOException("no stream url");
        long expires = now + 5 * 60_000;
        String iso = o.optString("expiresAt", "");
        if (!iso.isEmpty()) {
            try {
                expires = java.time.Instant.parse(iso).toEpochMilli();
            } catch (Throwable ignored) {
                /* keep the default */
            }
        }
        JSONObject sound = o.optJSONObject("sound");
        if (sound != null) {
            if (sounds.size() > 256) sounds.clear();
            sounds.put(trackId, sound);
        }
        if (streams.size() > 64) streams.clear();
        streams.put(trackId, new CachedUrl(url, expires));
        return url;
    }

    /** How a song sounds, as told with its last stream address. */
    @Nullable
    JSONObject sound(String trackId) {
        return sounds.get(trackId);
    }

    void invalidateStream(String trackId) {
        streams.remove(trackId);
    }

    static String pathId(String id) {
        return MediaIds.enc(id).replace("+", "%20");
    }

    @Nullable
    private static JSONObject rawRequest(String method, String base, String path, @Nullable JSONObject body, @Nullable String token)
        throws IOException {
        IOException last = null;
        for (int attempt = 0; attempt < (method.equals("GET") ? 2 : 1); attempt++) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(base + path).openConnection();
                c.setConnectTimeout(10_000);
                c.setReadTimeout(15_000);
                c.setRequestMethod(method);
                c.setRequestProperty("Accept", "application/json");
                c.setRequestProperty("User-Agent", "Nocturne-Android");
                if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
                if (body != null) {
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", "application/json");
                    byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                    try (OutputStream out = c.getOutputStream()) {
                        out.write(bytes);
                    }
                }
                int status = c.getResponseCode();
                if (status < 200 || status >= 300) {
                    HttpException error = httpError(status, c.getErrorStream());
                    if (status >= 500 && attempt == 0 && method.equals("GET")) {
                        last = error;
                        sleepQuietly(400);
                        continue;
                    }
                    throw error;
                }
                if (status == 204) return null;
                String text = readAll(c.getInputStream());
                if (text.trim().isEmpty()) return null;
                try {
                    return new JSONObject(text);
                } catch (JSONException e) {
                    throw new IOException("bad response");
                }
            } catch (HttpException e) {
                throw e;
            } catch (IOException e) {
                last = e;
                if (attempt == 0 && method.equals("GET")) sleepQuietly(400);
            } finally {
                if (c != null) c.disconnect();
            }
        }
        throw last != null ? last : new IOException("request failed");
    }

    private static void sleepQuietly(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static String readAll(InputStream in) throws IOException {
        try (InputStream is = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > MAX_BODY) throw new IOException("response too large");
            }
            return out.toString("UTF-8");
        }
    }

    /** Query string builder: {@code query("offset", 0, "limit", 100)}. */
    static String query(Object... kv) {
        Uri.Builder b = new Uri.Builder();
        for (int i = 0; i + 1 < kv.length; i += 2) b.appendQueryParameter(String.valueOf(kv[i]), String.valueOf(kv[i + 1]));
        String q = b.build().getEncodedQuery();
        return q == null ? "" : "?" + q;
    }
}
