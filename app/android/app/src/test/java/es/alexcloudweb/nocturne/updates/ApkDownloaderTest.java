package es.alexcloudweb.nocturne.updates;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class ApkDownloaderTest {
    // sha256("hello")
    private static final String HELLO = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

    @Test
    public void validatesTheFeedValues() {
        assertTrue(ApkDownloader.isValidSha256(HELLO));
        assertTrue(ApkDownloader.isValidSha256(HELLO.toUpperCase()));
        assertFalse(ApkDownloader.isValidSha256("abc"));
        assertFalse(ApkDownloader.isValidSha256(null));
        assertTrue(ApkDownloader.isAllowedUrl("https://nocturne.example/descargar/android-beta"));
        assertFalse(ApkDownloader.isAllowedUrl("http://nocturne.example/descargar/android"));
        assertFalse(ApkDownloader.isAllowedUrl("file:///sdcard/x.apk"));
        assertFalse(ApkDownloader.isAllowedUrl("not a url"));
        assertEquals("Nocturne-1.1.6-beta.9.apk", ApkDownloader.fileName("1.1.6-beta.9"));
        assertEquals("Nocturne-1.2.0.apk", ApkDownloader.fileName("../1.2.0"));
    }

    @Test
    public void hashesWhileCopyingAndReportsProgress() throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        long[] last = {-1, -1};
        String sha = ApkDownloader.copyHashing(new ByteArrayInputStream("hello".getBytes(StandardCharsets.UTF_8)), out, 5, (r, t) -> {
            last[0] = r;
            last[1] = t;
        });
        assertEquals(HELLO, sha);
        assertEquals("hello", out.toString("UTF-8"));
        assertEquals(5, last[0]);
        assertEquals(5, last[1]);
    }

    @Test
    public void refusesHugeDownloads() {
        InputStream endless = new InputStream() {
            @Override
            public int read() {
                return 0;
            }

            @Override
            public int read(byte[] b, int off, int len) {
                return len;
            }
        };
        try {
            ApkDownloader.copyHashing(endless, new java.io.OutputStream() {
                @Override
                public void write(int b) {}

                @Override
                public void write(byte[] b, int off, int len) {}
            }, -1, null);
            fail("expected too large");
        } catch (IOException e) {
            assertTrue(e.getMessage().contains("too large"));
        }
    }

    @Test
    public void reusesAFinishedDownloadOnlyWhenTheHashMatches() throws IOException {
        File f = File.createTempFile("nocturne", ".apk");
        try {
            try (FileOutputStream o = new FileOutputStream(f)) {
                o.write("hello".getBytes(StandardCharsets.UTF_8));
            }
            assertTrue(ApkDownloader.matches(f, HELLO));
            assertFalse(ApkDownloader.matches(f, HELLO.replace('2', '3')));
            assertFalse(ApkDownloader.matches(new File(f.getPath() + ".missing"), HELLO));
        } finally {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
    }
}
