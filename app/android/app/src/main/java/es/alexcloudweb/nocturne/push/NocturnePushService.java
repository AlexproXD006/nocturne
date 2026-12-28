package es.alexcloudweb.nocturne.push;

import androidx.annotation.NonNull;
import es.alexcloudweb.nocturne.AppScreen;
import es.alexcloudweb.nocturne.diag.AppLog;
import org.unifiedpush.android.connector.FailedReason;
import org.unifiedpush.android.connector.PushService;
import org.unifiedpush.android.connector.data.PushEndpoint;
import org.unifiedpush.android.connector.data.PushMessage;

/**
 * Web Push through the Google Play services of the phone, without a Firebase project: they carry the message encrypted,
 * and it is opened here (UnifiedPush connector). Works with the app closed.
 */
public final class NocturnePushService extends PushService {
    private static final String TAG = "NocturnePush";

    @Override
    public void onNewEndpoint(@NonNull PushEndpoint endpoint, @NonNull String instance) {
        if (endpoint.getPubKeySet() == null) {
            PushState.failed();
            return;
        }
        PushState.arrived(this, new PushState.Endpoint(endpoint.getUrl(), endpoint.getPubKeySet().getPubKey(), endpoint.getPubKeySet().getAuth()));
    }

    @Override
    public void onMessage(@NonNull PushMessage message, @NonNull String instance) {
        // Turned off here, and the server did not know yet.
        if (!message.getDecrypted() || PushState.saved(this) == null) return;
        PushNote note = PushNote.parse(message.getContent());
        if (note == null || AppScreen.isVisible()) return; // on screen, the app says it by itself
        try {
            MessageNotifier.show(this, note);
        } catch (RuntimeException e) {
            AppLog.w(TAG, "could not show a message", e);
        }
    }

    @Override
    public void onRegistrationFailed(@NonNull FailedReason reason, @NonNull String instance) {
        AppLog.w(TAG, "registration failed: " + reason);
        PushState.failed();
    }

    @Override
    public void onUnregistered(@NonNull String instance) {
        PushState.forget(this);
    }
}
