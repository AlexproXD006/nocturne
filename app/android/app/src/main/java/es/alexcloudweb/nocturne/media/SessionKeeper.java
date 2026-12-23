package es.alexcloudweb.nocturne.media;

import androidx.annotation.Nullable;
import es.alexcloudweb.nocturne.diag.AppLog;
import java.io.IOException;

/** Owns the session tokens of the whole app: one refresh at a time, stored before it is used. */
final class SessionKeeper {
    private static final String TAG = "SessionKeeper";

    interface Store {
        @Nullable
        NocturneAuth.Session load();

        /** Returns once the session is on disk ({@code null} erases it), false when it could not be written. */
        boolean save(@Nullable NocturneAuth.Session s);
    }

    /** Throws SessionEndedException when Nocturne itself says the session is over, IOException for anything else. */
    interface Refresher {
        NocturneAuth.Session refresh(NocturneAuth.Session current) throws IOException;
    }

    interface Listener {
        void onRefreshed(NocturneAuth.Session s);

        void onEnded(String reason);
    }

    /** Nocturne closed the session: its tokens are dead for good. */
    static final class SessionEndedException extends IOException {
        final String reason;

        SessionEndedException(String reason) {
            super("session ended: " + reason);
            this.reason = reason;
        }
    }

    private final Store store;
    private final Refresher refresher;
    private final Listener listener;
    /** Held for a whole refresh, network included; `this` only guards the state and is never held that long. */
    private final Object refreshLock = new Object();
    @Nullable private NocturneAuth.Session session;
    private boolean loaded;
    /** Refresh token of the session Nocturne closed, so that a late push of it does not bring it back. */
    @Nullable private String endedToken;
    @Nullable private String endedReason;

    SessionKeeper(Store store, Refresher refresher, Listener listener) {
        this.store = store;
        this.refresher = refresher;
        this.listener = listener;
    }

    @Nullable
    synchronized NocturneAuth.Session current() {
        if (!loaded) {
            loaded = true;
            session = store.load();
        }
        return session;
    }

    /** Why the last session is over, null when there is one or nobody closed it. */
    @Nullable
    synchronized String endedReason() {
        return endedReason;
    }

    /** From the app (sign in / sign out). */
    synchronized void set(@Nullable NocturneAuth.Session s) {
        NocturneAuth.Session prev = current();
        if (s != null) {
            if (s.refreshToken.equals(endedToken)) return;
            // Keep a newer token pair this process already refreshed on its own.
            if (prev != null && prev.userId.equals(s.userId) && prev.serverUrl.equals(s.serverUrl) && prev.expiresAt > s.expiresAt) return;
            endedReason = null;
        }
        session = s;
        persist(s);
    }

    /** `stale`: the session the caller used. Returns at once when somebody already replaced it. */
    NocturneAuth.Session refresh(NocturneAuth.Session stale) throws IOException {
        synchronized (refreshLock) {
            NocturneAuth.Session cur;
            synchronized (this) {
                cur = current();
                if (cur == null) throw new NocturneApi.AuthException("signed out");
                if (!cur.refreshToken.equals(stale.refreshToken)) return cur;
            }
            // The request runs without the state lock: current() and set() are called from the main thread.
            NocturneAuth.Session next;
            try {
                next = refresher.refresh(cur);
            } catch (SessionEndedException e) {
                synchronized (this) {
                    endedToken = cur.refreshToken;
                    if (!isStillCurrent(cur)) return replacement();
                    endedReason = e.reason;
                    session = null;
                    persist(null);
                }
                try {
                    listener.onEnded(e.reason);
                } catch (Throwable t) {
                    AppLog.w(TAG, "session listener failed", t);
                }
                throw new NocturneApi.AuthException("session ended");
            }
            synchronized (this) {
                if (!isStillCurrent(cur)) return replacement();
                next = session.withTokens(next.accessToken, next.refreshToken, next.expiresAt);
                // The old refresh token is spent: the new one must be on disk before anyone relies on it.
                persist(next);
                session = next;
            }
            try {
                listener.onRefreshed(next);
            } catch (Throwable t) {
                AppLog.w(TAG, "session listener failed", t);
            }
            return next;
        }
    }

    private boolean isStillCurrent(NocturneAuth.Session asked) {
        return session != null && session.refreshToken.equals(asked.refreshToken);
    }

    /** Somebody signed out or in during the request: its answer is thrown away. */
    private NocturneAuth.Session replacement() throws NocturneApi.AuthException {
        if (session == null) throw new NocturneApi.AuthException("signed out");
        return session;
    }

    private void persist(@Nullable NocturneAuth.Session s) {
        if (!store.save(s) && !store.save(s)) AppLog.w(TAG, "session not stored, kept in memory only");
    }
}
