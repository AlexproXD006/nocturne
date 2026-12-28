package es.alexcloudweb.nocturne.push;

import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import es.alexcloudweb.nocturne.MainActivity;
import es.alexcloudweb.nocturne.R;

/** The notifications of what friends write: one for each conversation, with the last messages in it. */
final class MessageNotifier {
    private MessageNotifier() {}

    static final String ACTION_OPEN_CHAT = "es.alexcloudweb.nocturne.action.OPEN_CHAT";
    static final String EXTRA_FROM = "es.alexcloudweb.nocturne.extra.CHAT_FROM";
    private static final String CHANNEL_ID = "nocturne_messages";
    private static final int ID = 0x4e4d; // "NM"; the tag says whose it is
    private static final String TAG_PREFIX = "chat:";

    /** Whether Android lets the app show them: the app's own switch and that of these messages. */
    static boolean allowed(@NonNull Context ctx) {
        if (!NotificationManagerCompat.from(ctx).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT < 26) return true;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        NotificationChannel ch = nm == null ? null : nm.getNotificationChannel(CHANNEL_ID);
        return ch == null || ch.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    private static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;
        // Again each time: the name follows the language of the phone, and what the person chose stays.
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, ctx.getString(R.string.nocturne_messages_channel_name), NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription(ctx.getString(R.string.nocturne_messages_channel_description));
        nm.createNotificationChannel(ch);
    }

    /** What is already shown of this conversation, to add to it. */
    @Nullable
    private static NotificationCompat.MessagingStyle shown(Context ctx, String tag) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return null;
        for (StatusBarNotification n : nm.getActiveNotifications()) {
            if (n.getId() == ID && tag.equals(n.getTag())) return NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(n.getNotification());
        }
        return null;
    }

    @SuppressLint("MissingPermission") // `allowed` looks at it
    static void show(@NonNull Context ctx, @NonNull PushNote note) {
        ensureChannel(ctx);
        if (!allowed(ctx)) return;
        String tag = TAG_PREFIX + note.from;
        Person friend = new Person.Builder().setKey(note.from).setName(note.title).build();
        NotificationCompat.MessagingStyle style = shown(ctx, tag);
        if (style == null) style = new NotificationCompat.MessagingStyle(new Person.Builder().setName(ctx.getString(R.string.nocturne_messages_me)).build());
        style.addMessage(note.body, System.currentTimeMillis(), friend);

        Intent tap = new Intent(ctx, MainActivity.class).setAction(ACTION_OPEN_CHAT).putExtra(EXTRA_FROM, note.from)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        // Extras do not tell two of them apart: the request code does.
        PendingIntent open = PendingIntent.getActivity(ctx, note.from.hashCode(), tap, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        int icon = ctx.getResources().getIdentifier("ic_stat_nocturne", "drawable", ctx.getPackageName());
        NotificationManagerCompat.from(ctx).notify(tag, ID, new NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(icon != 0 ? icon : ctx.getApplicationInfo().icon)
            .setStyle(style)
            .setContentTitle(note.title)
            .setContentText(note.body)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(open)
            .setAutoCancel(true)
            .build());
    }

    static void clear(@NonNull Context ctx, @NonNull String from) {
        NotificationManagerCompat.from(ctx).cancel(TAG_PREFIX + from, ID);
    }

    static void clearAll(@NonNull Context ctx) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        for (StatusBarNotification n : nm.getActiveNotifications()) if (n.getId() == ID && n.getTag() != null) nm.cancel(n.getTag(), ID);
    }
}
