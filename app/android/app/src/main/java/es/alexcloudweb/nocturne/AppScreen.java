package es.alexcloudweb.nocturne;

import android.app.Activity;
import android.app.Application;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.view.Display;
import android.view.WindowManager;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import es.alexcloudweb.nocturne.diag.AppLog;

/**
 * Whether the app is on screen, and at how many pictures a second. Many phones leave a WebView at 60 on a screen that
 * reaches 90, 120 or more: the app asks for the most it gives, except while saving battery.
 */
public final class AppScreen implements Application.ActivityLifecycleCallbacks {
    private static volatile boolean visible;

    /** The player can be seen (another activity of ours, such as a widget's settings, does not count). */
    public static boolean isVisible() {
        return visible;
    }

    /** The fastest of {@code rates} up to 240; 0 (no preference) when none is faster than 60. */
    static float fastest(@NonNull float[] rates) {
        float best = 0;
        for (float r : rates) if (r > 61 && r < 241 && r > best) best = r;
        return best;
    }

    @SuppressWarnings("deprecation") // Activity.getDisplay needs Android 11
    private static void askForSpeed(Activity a) {
        try {
            PowerManager power = (PowerManager) a.getSystemService(Context.POWER_SERVICE);
            Display display = Build.VERSION.SDK_INT >= 30 ? a.getDisplay() : a.getWindowManager().getDefaultDisplay();
            if (display == null) return;
            Display.Mode now = display.getMode();
            Display.Mode[] modes = display.getSupportedModes();
            float[] rates = new float[modes.length];
            for (int i = 0; i < modes.length; i++) {
                // One of another resolution would make the screen blink.
                boolean same = modes[i].getPhysicalWidth() == now.getPhysicalWidth() && modes[i].getPhysicalHeight() == now.getPhysicalHeight();
                rates[i] = same ? modes[i].getRefreshRate() : 0;
            }
            float wanted = power != null && power.isPowerSaveMode() ? 0 : fastest(rates);
            WindowManager.LayoutParams p = a.getWindow().getAttributes();
            if (p.preferredRefreshRate == wanted) return;
            p.preferredRefreshRate = wanted;
            a.getWindow().setAttributes(p);
        } catch (RuntimeException e) {
            AppLog.w("NocturneScreen", "could not ask for a faster screen", e);
        }
    }

    @Override
    public void onActivityStarted(@NonNull Activity a) {
        if (a instanceof MainActivity) visible = true;
    }

    @Override
    public void onActivityResumed(@NonNull Activity a) {
        if (a instanceof MainActivity) askForSpeed(a);
    }

    @Override
    public void onActivityStopped(@NonNull Activity a) {
        if (a instanceof MainActivity) visible = false;
    }

    @Override public void onActivityCreated(@NonNull Activity a, @Nullable Bundle state) {}
    @Override public void onActivityPaused(@NonNull Activity a) {}
    @Override public void onActivitySaveInstanceState(@NonNull Activity a, @NonNull Bundle state) {}
    @Override public void onActivityDestroyed(@NonNull Activity a) {}
}
