package es.alexcloudweb.nocturne.media;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;
import org.junit.Test;

public class SessionKeeperTest {
    private static final String SERVER = "https://music.example";

    private static NocturneAuth.Session tokens(String user, String refresh, long expiresAt) {
        return new NocturneAuth.Session(SERVER, "access-" + refresh, refresh, expiresAt, user, "profile-" + user);
    }

    private static final class Fake implements SessionKeeper.Store, SessionKeeper.Refresher, SessionKeeper.Listener {
        NocturneAuth.Session disk = tokens("ana", "r1", 100);
        final AtomicInteger requests = new AtomicInteger();
        final List<String> log = new ArrayList<>();
        IOException failure;
        boolean diskBroken;
        CountDownLatch gate;
        final SessionKeeper keeper = new SessionKeeper(this, this, this);

        @Override
        public NocturneAuth.Session load() {
            return disk;
        }

        @Override
        public boolean save(NocturneAuth.Session s) {
            log.add("save " + (s == null ? "none" : s.refreshToken));
            if (diskBroken) return false;
            disk = s;
            return true;
        }

        @Override
        public NocturneAuth.Session refresh(NocturneAuth.Session current) throws IOException {
            requests.incrementAndGet();
            if (gate != null) {
                try {
                    gate.await();
                } catch (InterruptedException e) {
                    throw new IOException(e);
                }
            }
            if (failure != null) throw failure;
            return current.withTokens("access-2", "r2", 200);
        }

        @Override
        public void onRefreshed(NocturneAuth.Session s) {
            log.add("refreshed " + s.refreshToken);
        }

        @Override
        public void onEnded(String reason) {
            log.add("ended " + reason);
        }

        String[] events() {
            return log.toArray(new String[0]);
        }
    }

    @Test
    public void eightThreadsRefreshOnce() throws Exception {
        Fake f = new Fake();
        f.gate = new CountDownLatch(1);
        NocturneAuth.Session stale = f.keeper.current();
        List<String> got = new ArrayList<>();
        List<Thread> threads = new ArrayList<>();
        for (int i = 0; i < 8; i++) {
            Thread t = new Thread(() -> {
                try {
                    String token = f.keeper.refresh(stale).refreshToken;
                    synchronized (got) {
                        got.add(token);
                    }
                } catch (IOException e) {
                    throw new AssertionError(e);
                }
            });
            threads.add(t);
            t.start();
        }
        // One thread sits in the request, the other seven wait for the keeper.
        while (f.requests.get() == 0 || threads.stream().filter(t -> t.getState() == Thread.State.BLOCKED).count() < 7) Thread.yield();
        f.gate.countDown();
        for (Thread t : threads) t.join();
        assertEquals(1, f.requests.get());
        assertEquals(8, got.size());
        assertTrue(got.stream().allMatch("r2"::equals));
    }

    @Test
    public void storesBeforeAnnouncingAndReturning() throws Exception {
        Fake f = new Fake();
        NocturneAuth.Session next = f.keeper.refresh(f.keeper.current());
        assertEquals("r2", next.refreshToken);
        assertEquals("r2", f.disk.refreshToken);
        assertEquals("profile-ana", next.profile);
        assertArrayEquals(new String[] {"save r2", "refreshed r2"}, f.events());
    }

    @Test
    public void networkFailureAndForeignRefusalKeepTheSession() {
        for (IOException failure : new IOException[] {
            new IOException("offline"), NocturneApi.refreshFailure(new NocturneApi.HttpException(403, "", "")),
            NocturneApi.refreshFailure(new NocturneApi.HttpException(401, "", ""))
        }) {
            Fake f = new Fake();
            f.failure = failure;
            try {
                f.keeper.refresh(f.keeper.current());
                fail();
            } catch (IOException e) {
                assertFalse(e instanceof NocturneApi.AuthException);
            }
            assertNotNull(f.keeper.current());
            assertNotNull(f.disk);
            assertTrue(f.log.isEmpty());
        }
    }

    @Test
    public void aRealEndErasesAnnouncesOnceAndStopsRequests() throws Exception {
        Fake f = new Fake();
        f.failure = NocturneApi.refreshFailure(new NocturneApi.HttpException(401, "session_revoked", ""));
        NocturneAuth.Session stale = f.keeper.current();
        for (int i = 0; i < 3; i++) {
            try {
                f.keeper.refresh(stale);
                fail();
            } catch (NocturneApi.AuthException expected) {
                /* signed out */
            }
        }
        assertEquals(1, f.requests.get());
        assertNull(f.disk);
        assertNull(f.keeper.current());
        assertEquals("session_revoked", f.keeper.endedReason());
        assertArrayEquals(new String[] {"save none", "ended session_revoked"}, f.events());

        f.keeper.set(stale); // the app pushes the dead session back
        assertNull(f.keeper.current());
        f.keeper.set(tokens("ana", "r9", 50)); // a new sign in
        assertEquals("r9", f.keeper.current().refreshToken);
        assertNull(f.keeper.endedReason());
    }

    @Test
    public void setIgnoresAnOlderSessionButTakesAnotherAccount() {
        Fake f = new Fake();
        f.keeper.set(tokens("ana", "old", 50));
        assertEquals("r1", f.keeper.current().refreshToken);
        f.keeper.set(tokens("bea", "other", 50));
        assertEquals("other", f.disk.refreshToken);
        f.keeper.set(null);
        assertNull(f.keeper.current());
        assertNull(f.disk);
    }

    @Test
    public void aFailingSaveIsRetriedAndTheSessionStaysInMemory() throws Exception {
        Fake f = new Fake();
        f.diskBroken = true;
        assertEquals("r2", f.keeper.refresh(f.keeper.current()).refreshToken);
        assertEquals("r2", f.keeper.current().refreshToken);
        assertArrayEquals(new String[] {"save r2", "save r2", "refreshed r2"}, f.events());
    }

    @Test
    public void onlyNocturnes401CodesEndASession() {
        for (String code : new String[] {"token_expired", "session_revoked", "account_disabled", "unauthorized"}) {
            assertTrue(NocturneApi.isSessionEnd(401, code));
            assertFalse(NocturneApi.isSessionEnd(403, code));
        }
        assertFalse(NocturneApi.isSessionEnd(401, ""));
        assertFalse(NocturneApi.isSessionEnd(401, "bad_request"));
    }

    /** A refresh stopped in the middle of its request. */
    private static final class Stalled {
        final Fake f = new Fake();
        NocturneAuth.Session got;
        IOException thrown;
        final Thread thread;

        Stalled() {
            f.gate = new CountDownLatch(1);
            NocturneAuth.Session stale = f.keeper.current();
            thread = new Thread(() -> {
                try {
                    got = f.keeper.refresh(stale);
                } catch (IOException e) {
                    thrown = e;
                }
            });
            thread.start();
            while (f.requests.get() == 0) Thread.yield();
        }

        void finish() throws InterruptedException {
            f.gate.countDown();
            thread.join();
        }
    }

    @Test(timeout = 5_000)
    public void readingTheSessionDoesNotWaitForTheNetwork() throws Exception {
        Stalled s = new Stalled();
        long start = System.nanoTime();
        assertEquals("r1", s.f.keeper.current().refreshToken);
        assertNull(s.f.keeper.endedReason());
        assertTrue(System.nanoTime() - start < 100_000_000L);
        s.finish();
        assertEquals("r2", s.got.refreshToken);
    }

    @Test(timeout = 5_000)
    public void signingOutDuringARefreshDoesNotReviveTheSession() throws Exception {
        Stalled s = new Stalled();
        s.f.keeper.set(null);
        s.finish();
        assertTrue(s.thrown instanceof NocturneApi.AuthException);
        assertNull(s.f.keeper.current());
        assertNull(s.f.disk);
        assertArrayEquals(new String[] {"save none"}, s.f.events());
    }

    @Test(timeout = 5_000)
    public void anotherAccountDuringARefreshKeepsItsSession() throws Exception {
        Stalled s = new Stalled();
        s.f.keeper.set(tokens("bea", "other", 50));
        s.finish();
        assertEquals("other", s.got.refreshToken);
        assertEquals("other", s.f.disk.refreshToken);
        assertArrayEquals(new String[] {"save other"}, s.f.events());
    }

    @Test(timeout = 5_000)
    public void aLateEndDoesNotCloseTheNewAccount() throws Exception {
        Stalled s = new Stalled();
        s.f.failure = NocturneApi.refreshFailure(new NocturneApi.HttpException(401, "session_revoked", ""));
        s.f.keeper.set(tokens("bea", "other", 50));
        s.finish();
        assertEquals("other", s.got.refreshToken);
        assertEquals("other", s.f.keeper.current().refreshToken);
        assertEquals("other", s.f.disk.refreshToken);
        assertNull(s.f.keeper.endedReason());
        assertArrayEquals(new String[] {"save other"}, s.f.events());
    }

    private static NocturneApi.HttpException error(String body) {
        return NocturneApi.httpError(401, new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }

    @Test
    public void readsCodeAndReasonOnlyFromNocturnesErrorBody() {
        NocturneApi.HttpException e = error("{\"message\":\"x\",\"code\":\"token_expired\",\"reason\":\"reuse\"}");
        assertEquals("token_expired", e.code);
        assertEquals("reuse", e.reason);
        for (String body : new String[] {"<html>login</html>", "{\"error\":\"denied\",\"reason\":\"x\"}", "{\"code\":401}", ""}) {
            assertEquals("", error(body).code);
            assertEquals("", error(body).reason);
        }
        assertEquals("", NocturneApi.httpError(401, null).code);
    }

    @Test
    public void profileIsOptionalInStoredSessions() throws Exception {
        JSONObject old = new JSONObject().put("serverUrl", SERVER).put("accessToken", "a").put("refreshToken", "r").put("userId", "ana");
        NocturneAuth.Session s = NocturneAuth.Session.fromJson(old);
        assertNull(s.profile);
        assertFalse(s.toJson().has("profile"));
        assertEquals("{\"x\":1}", NocturneAuth.Session.fromJson(old.put("profile", "{\"x\":1}")).toJson().getString("profile"));
    }
}
