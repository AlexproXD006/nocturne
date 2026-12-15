package es.alexcloudweb.nocturne.updates;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import java.io.File;
import es.alexcloudweb.nocturne.diag.AppLog;
import androidx.annotation.Nullable;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * JS API ({@code registerPlugin('NocturneUpdates')}), see platform/nocturneUpdates.ts:
 * <ul>
 *   <li>{@code configure({ serverUrl, channel })}: remember the feed and schedule the periodic
 *       background check (unique work, UPDATE policy: re-configuring keeps the schedule).
 *   <li>{@code clear()}: logout; cancels the work, forgets the feed, removes a posted notification.
 *   <li>{@code notify({ version })} → {@code { posted }}: foreground check found an update; posts the
 *       same notification once per version (shared dedupe with the worker).
 *   <li>{@code download({ url, sha256, version })}: downloads the update APK into the cache (event
 *       {@code downloadProgress {received,total}}), checks the feed's SHA-256 and that it is this app's package.
 *   <li>{@code install({ ask? })} → {@code { started } | { needsPermission }}: opens the system installer for the
 *       downloaded APK, or the "install unknown apps" setting the first time.
 *   <li>event {@code updateTapped} {@code { version }}: the app was opened from the notification
 *       (retained until a listener is attached, so a cold start is not missed).
 * </ul>
 */
@CapacitorPlugin(name = "NocturneUpdates")
public class NocturneUpdatesPlugin extends Plugin {
    private static final String TAG = "NocturneUpdates";

    @Override
    public void load() {
        try {
            Activity a = getActivity();
            if (a != null) deliverTap(a.getIntent());
        } catch (Throwable t) {
            AppLog.w(TAG, "launch intent check failed", t);
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        try {
            deliverTap(intent);
        } catch (Throwable t) {
            AppLog.w(TAG, "new intent check failed", t);
        }
    }

    private void deliverTap(@Nullable Intent intent) {
        if (intent == null || !UpdateNotifier.ACTION_SHOW_UPDATE.equals(intent.getAction())) return;
        String version = intent.getStringExtra(UpdateNotifier.EXTRA_VERSION);
        // Consume it so a later recreate doesn't replay the tap.
        intent.setAction(Intent.ACTION_MAIN);
        intent.removeExtra(UpdateNotifier.EXTRA_VERSION);
        JSObject data = new JSObject();
        data.put("version", UpdatePrefs.isValidVersion(version) ? version.trim() : "");
        notifyListeners("updateTapped", data, true);
    }

    @PluginMethod
    public void configure(PluginCall call) {
        try {
            String server = UpdatePrefs.normaliseServerUrl(call.getString("serverUrl"));
            String channel = call.getString("channel");
            if (server == null || !UpdatePrefs.isValidChannel(channel)) {
                call.reject("invalid serverUrl or channel");
                return;
            }
            UpdatePrefs.save(getContext(), server, channel);
            UpdateCheckWorker.schedule(getContext());
            call.resolve();
        } catch (Throwable t) {
            AppLog.w(TAG, "configure failed", t);
            call.reject("configure failed");
        }
    }

    @PluginMethod
    public void clear(PluginCall call) {
        try {
            UpdateCheckWorker.cancel(getContext());
            UpdatePrefs.clearTarget(getContext());
            UpdateNotifier.cancel(getContext());
        } catch (Throwable t) {
            AppLog.w(TAG, "clear failed", t);
        }
        call.resolve();
    }

    @PluginMethod
    public void notify(PluginCall call) {
        boolean posted = false;
        try {
            posted = UpdateNotifier.notifyOnce(getContext(), call.getString("version"));
        } catch (Throwable t) {
            AppLog.w(TAG, "notify failed", t);
        }
        JSObject res = new JSObject();
        res.put("posted", posted);
        call.resolve(res);
    }

    /** The verified APK of the last download (survives the plugin being re-created with the activity). */
    @Nullable private static volatile File downloaded;
    private static volatile boolean downloading;

    @PluginMethod
    public void download(PluginCall call) {
        final String url = call.getString("url");
        final String sha = call.getString("sha256");
        final String version = call.getString("version");
        if (!ApkDownloader.isAllowedUrl(url) || !ApkDownloader.isValidSha256(sha) || !UpdatePrefs.isValidVersion(version)) {
            call.reject("invalid update", "invalid");
            return;
        }
        if (downloading) {
            call.reject("already downloading", "busy");
            return;
        }
        downloading = true;
        final Context ctx = getContext().getApplicationContext();
        new Thread(() -> {
            try {
                File dir = new File(ctx.getCacheDir(), "updates");
                File dest = new File(dir, ApkDownloader.fileName(version));
                // Old updates are never needed again.
                File[] old = dir.listFiles();
                if (old != null) for (File f : old) if (!f.getName().equals(dest.getName())) //noinspection ResultOfMethodCallIgnored
                    f.delete();
                if (!ApkDownloader.matches(dest, sha)) {
                    ApkDownloader.download(url.trim(), sha, dest, (received, total) -> {
                        JSObject p = new JSObject();
                        p.put("received", received);
                        p.put("total", total);
                        notifyListeners("downloadProgress", p);
                    });
                }
                PackageInfo info = ctx.getPackageManager().getPackageArchiveInfo(dest.getPath(), 0);
                if (info == null || !ctx.getPackageName().equals(info.packageName)) {
                    //noinspection ResultOfMethodCallIgnored
                    dest.delete();
                    throw new java.io.IOException("not a Nocturne APK");
                }
                downloaded = dest;
                call.resolve();
            } catch (Throwable t) {
                AppLog.w(TAG, "update download failed: " + t.getClass().getSimpleName() + ": " + t.getMessage());
                call.reject("download failed", "failed");
            } finally {
                downloading = false;
            }
        }, "nocturne-update-download").start();
    }

    @PluginMethod
    public void install(PluginCall call) {
        try {
            File f = downloaded;
            if (f == null || !f.isFile()) {
                call.reject("nothing downloaded", "missing");
                return;
            }
            Context ctx = getContext();
            JSObject res = new JSObject();
            if (Build.VERSION.SDK_INT >= 26 && !ctx.getPackageManager().canRequestPackageInstalls()) {
                if (!Boolean.TRUE.equals(call.getBoolean("ask", true))) {
                    // Automatic retry on return: still not allowed, don't send the user to the settings again.
                    res.put("needsPermission", true);
                    call.resolve(res);
                    return;
                }
                // First time: Android asks the user to allow Nocturne to install apps; they come back and tap Install again.
                Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + ctx.getPackageName()))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(s);
                res.put("needsPermission", true);
                call.resolve(res);
                return;
            }
            Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", f);
            Intent i = new Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            res.put("started", true);
            call.resolve(res);
        } catch (Throwable t) {
            AppLog.w(TAG, "install failed", t);
            call.reject("install failed", "failed");
        }
    }
}
