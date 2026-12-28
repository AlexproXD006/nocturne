package es.alexcloudweb.nocturne.push;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import es.alexcloudweb.nocturne.diag.AppLog;
import org.unifiedpush.android.connector.UnifiedPush;

/**
 * JS API ({@code registerPlugin('NocturnePush')}): messages of friends with the app closed.
 * <ul>
 *   <li>{@code getState()} → {@code { state: 'on' | 'off' | 'denied' | 'unsupported' }}; unsupported without Google Play services.
 *   <li>{@code enable({ key })} → {@code { endpoint, p256dh, auth }}; {@code key} is the server's VAPID one. Again to renew
 *       it. Rejects with {@code denied} (Android does not let the app notify) or {@code unavailable}.
 *   <li>{@code disable()} → {@code { endpoint? }}, the one there was; what is shown goes away.
 *   <li>{@code clear({ from })}: that conversation has been opened.
 *   <li>event {@code tapped { from }}: opened from a notification (retained until somebody listens).
 *   <li>event {@code changed { endpoint, p256dh, auth }}: a new address that nobody asked for.
 * </ul>
 */
@CapacitorPlugin(name = "NocturnePush")
public class NocturnePushPlugin extends Plugin implements PushState.Listener {
    private static final String TAG = "NocturnePush";
    private static final String INSTANCE = "default";
    private static final long WAIT_MS = 20_000;

    /** All on the main thread. */
    private final Handler main = new Handler(Looper.getMainLooper());
    @Nullable private PluginCall waiting;
    private final Runnable tooLate = () -> finish(null);

    @Override
    public void load() {
        PushState.listen(this);
        Activity a = getActivity();
        if (a != null) deliverTap(a.getIntent());
    }

    @Override
    protected void handleOnDestroy() {
        PushState.unlisten(this);
        main.removeCallbacks(tooLate);
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        deliverTap(intent);
    }

    private void deliverTap(@Nullable Intent intent) {
        if (intent == null || !MessageNotifier.ACTION_OPEN_CHAT.equals(intent.getAction())) return;
        String from = intent.getStringExtra(MessageNotifier.EXTRA_FROM);
        // Used once: a later recreate must not open it again.
        intent.setAction(Intent.ACTION_MAIN);
        intent.removeExtra(MessageNotifier.EXTRA_FROM);
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0 || !PushNote.isId(from)) return;
        notifyListeners("tapped", new JSObject().put("from", from), true);
    }

    private static boolean available(Context ctx) {
        return UnifiedPush.getDistributors(ctx).contains(ctx.getPackageName());
    }

    @PluginMethod
    public void getState(PluginCall call) {
        Context ctx = getContext();
        String state;
        if (!available(ctx)) state = "unsupported";
        else if (!MessageNotifier.allowed(ctx)) state = "denied";
        else state = PushState.saved(ctx) == null ? "off" : "on";
        call.resolve(new JSObject().put("state", state));
    }

    @PluginMethod
    public void enable(PluginCall call) {
        main.post(() -> {
            Context ctx = getContext();
            String key = call.getString("key");
            if (key == null || !available(ctx)) {
                call.reject("push is not available", "unavailable");
                return;
            }
            if (!MessageNotifier.allowed(ctx)) {
                call.reject("notifications are not allowed", "denied");
                return;
            }
            if (waiting != null) finish(null);
            waiting = call;
            main.postDelayed(tooLate, WAIT_MS);
            try {
                // Always the one inside this app: the server only sends to services it knows.
                UnifiedPush.saveDistributor(ctx, ctx.getPackageName());
                UnifiedPush.register(ctx, INSTANCE, null, key);
            } catch (Exception e) { // Kotlin's checked exceptions are not declared
                AppLog.w(TAG, "could not register", e);
                finish(null);
            }
        });
    }

    @Override
    public void onEndpoint(@Nullable PushState.Endpoint endpoint) {
        main.post(() -> {
            if (waiting != null) finish(endpoint);
            else if (endpoint != null) notifyListeners("changed", wire(endpoint), true);
        });
    }

    private static JSObject wire(@NonNull PushState.Endpoint e) {
        return new JSObject().put("endpoint", e.url).put("p256dh", e.p256dh).put("auth", e.auth);
    }

    private void finish(@Nullable PushState.Endpoint endpoint) {
        PluginCall call = waiting;
        waiting = null;
        main.removeCallbacks(tooLate);
        if (call == null) return;
        if (endpoint == null) call.reject("push is not available", "unavailable");
        else call.resolve(wire(endpoint));
    }

    @PluginMethod
    public void disable(PluginCall call) {
        main.post(() -> {
            Context ctx = getContext();
            PushState.Endpoint had = PushState.saved(ctx);
            PushState.forget(ctx);
            finish(null);
            // First of all: somebody else may be about to hold the phone.
            try {
                MessageNotifier.clearAll(ctx);
            } catch (RuntimeException e) {
                AppLog.w(TAG, "could not clear the messages", e);
            }
            try {
                UnifiedPush.unregister(ctx, INSTANCE);
            } catch (Exception e) { // Kotlin's checked exceptions are not declared
                AppLog.w(TAG, "could not unregister", e);
            }
            JSObject res = new JSObject();
            if (had != null) res.put("endpoint", had.url);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void clear(PluginCall call) {
        String from = call.getString("from");
        if (PushNote.isId(from)) MessageNotifier.clear(getContext(), from);
        call.resolve();
    }
}
