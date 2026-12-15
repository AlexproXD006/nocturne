package es.alexcloudweb.nocturne.updates;

import androidx.annotation.Nullable;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Downloads the update APK into the app cache and checks it against the SHA-256 the server's update feed
 * published. Plain Java so the checks are unit tested; the plugin adds the Android parts (package check, installer).
 */
final class ApkDownloader {
    static final long MAX_BYTES = 400L * 1024 * 1024;
    private static final Pattern SHA256 = Pattern.compile("^[0-9a-fA-F]{64}$");

    interface Progress {
        void on(long received, long total);
    }

    private ApkDownloader() {}

    static boolean isValidSha256(@Nullable String s) {
        return s != null && SHA256.matcher(s.trim()).matches();
    }

    /** Only HTTPS (the server's /descargar link redirects to the GitHub release asset, also HTTPS). */
    static boolean isAllowedUrl(@Nullable String url) {
        if (url == null) return false;
        try {
            URL u = new URL(url.trim());
            return "https".equals(u.getProtocol()) && u.getHost() != null && !u.getHost().isEmpty();
        } catch (IOException e) {
            return false;
        }
    }

    static String fileName(String version) {
        return "Nocturne-" + version.trim().replaceAll("[^0-9A-Za-z.-]", "").replace("..", "") + ".apk";
    }

    static String sha256Hex(File f) throws IOException {
        try (InputStream in = new FileInputStream(f)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
            return hex(md.digest());
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }

    static String hex(byte[] b) {
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte x : b) sb.append(String.format(Locale.ROOT, "%02x", x));
        return sb.toString();
    }

    /** True when {@code f} exists and has exactly the expected hash (an earlier, finished download). */
    static boolean matches(File f, String sha256) {
        try {
            return f.isFile() && sha256Hex(f).equalsIgnoreCase(sha256.trim());
        } catch (IOException e) {
            return false;
        }
    }

    /** Copies {@code in} to {@code out}, hashing it; throws when it is too large. Returns the hex SHA-256. */
    static String copyHashing(InputStream in, OutputStream out, long total, @Nullable Progress progress) throws IOException {
        MessageDigest md;
        try {
            md = MessageDigest.getInstance("SHA-256");
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
        byte[] buf = new byte[64 * 1024];
        long received = 0;
        long lastReport = 0;
        int n;
        while ((n = in.read(buf)) > 0) {
            received += n;
            if (received > MAX_BYTES) throw new IOException("update too large");
            md.update(buf, 0, n);
            out.write(buf, 0, n);
            long now = System.currentTimeMillis();
            if (progress != null && now - lastReport >= 200) {
                lastReport = now;
                progress.on(received, total);
            }
        }
        if (progress != null) progress.on(received, total > 0 ? total : received);
        return hex(md.digest());
    }

    /** Downloads {@code url} to {@code dest} (via a .part file) and verifies the hash; deletes the file on mismatch. */
    static void download(String url, String sha256, File dest, @Nullable Progress progress) throws IOException {
        File dir = dest.getParentFile();
        if (dir != null && !dir.isDirectory() && !dir.mkdirs()) throw new IOException("no cache dir");
        File part = new File(dest.getPath() + ".part");
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setInstanceFollowRedirects(true);
            c.setConnectTimeout(15_000);
            c.setReadTimeout(30_000);
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
            if (!"https".equals(c.getURL().getProtocol())) throw new IOException("redirected off HTTPS");
            long total = c.getContentLengthLong();
            if (total > MAX_BYTES) throw new IOException("update too large");
            String got;
            try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(part)) {
                got = copyHashing(in, out, total, progress);
            }
            if (!got.equalsIgnoreCase(sha256.trim())) {
                //noinspection ResultOfMethodCallIgnored
                part.delete();
                throw new IOException("checksum mismatch");
            }
            //noinspection ResultOfMethodCallIgnored
            dest.delete();
            if (!part.renameTo(dest)) throw new IOException("rename failed");
        } finally {
            c.disconnect();
            //noinspection ResultOfMethodCallIgnored
            part.delete();
        }
    }
}
