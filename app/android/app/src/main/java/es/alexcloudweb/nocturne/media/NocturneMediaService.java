package es.alexcloudweb.nocturne.media;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import es.alexcloudweb.nocturne.diag.AppLog;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.annotation.OptIn;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.Timeline;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.session.CommandButton;
import androidx.media3.session.DefaultMediaNotificationProvider;
import androidx.media3.session.LibraryResult;
import androidx.media3.session.MediaConstants;
import androidx.media3.session.MediaLibraryService;
import androidx.media3.session.MediaSession;
import androidx.media3.session.SessionCommand;
import androidx.media3.session.SessionCommands;
import androidx.media3.session.SessionError;
import androidx.media3.session.SessionResult;
import com.google.common.collect.ImmutableList;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.common.util.concurrent.ListeningExecutorService;
import com.google.common.util.concurrent.MoreExecutors;
import es.alexcloudweb.nocturne.MainActivity;
import es.alexcloudweb.nocturne.R;
import es.alexcloudweb.nocturne.widget.WidgetState;
import es.alexcloudweb.nocturne.widget.WidgetUpdater;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Nocturne's playback engine and its Android Auto / system media browser.
 *
 * <p>ExoPlayer runs here (foreground service, audio focus, becoming-noisy, wake lock, gapless), not in
 * the WebView. The WebView is a remote UI: {@link NocturneMediaPlugin} forwards its queue and transport
 * commands through {@link EventHub}, and this service reports state back as events. Stream URLs are
 * resolved lazily with the stored session ({@link NocturneApi}), so the service also works when the app
 * process was cold-started by Android Auto with the phone locked.
 *
 * <p>The {@link MediaLibrarySession} exposes the browse tree ({@link Library}), voice search, and the
 * Like / Shuffle / Repeat buttons.
 */
@OptIn(markerClass = UnstableApi.class)
public final class NocturneMediaService extends MediaLibraryService implements ConnectLink.Player {
    private static final String TAG = "NocturneMedia";

    static final String ACTION_LIKE = "es.alexcloudweb.nocturne.media.LIKE";
    static final String ACTION_SHUFFLE = "es.alexcloudweb.nocturne.media.SHUFFLE";
    static final String ACTION_REPEAT = "es.alexcloudweb.nocturne.media.REPEAT";

    private static final SessionCommand LIKE = new SessionCommand(ACTION_LIKE, Bundle.EMPTY);
    private static final SessionCommand SHUFFLE = new SessionCommand(ACTION_SHUFFLE, Bundle.EMPTY);
    private static final SessionCommand REPEAT = new SessionCommand(ACTION_REPEAT, Bundle.EMPTY);

    private static final long TICK_MS = 1000;
    private static final int MAX_FACTS = 3000;
    /** How often the session (queue + position) is saved while playing. */
    private static final long PERSIST_MS = 5000;
    private long lastPersistAt;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ListeningExecutorService io = MoreExecutors.listeningDecorator(Executors.newFixedThreadPool(3));
    private final Map<String, String> trackJson = new HashMap<>();
    private final Set<String> likedIds = ConcurrentHashMap.newKeySet();
    private final ListenTracker listen = new ListenTracker();
    private final Map<String, List<Library.Node>> searchResults = new ConcurrentHashMap<>();

    @Nullable private ExoPlayer player;
    @Nullable private MediaLibrarySession session;
    /** What the session sees: local ExoPlayer, or the mirrored Connect device while this phone controls one. */
    @Nullable private RemoteControlPlayer remotePlayer;
    @Nullable private NocturneApi api;
    @Nullable private Library library;
    @Nullable private PlayReporter reporter;
    @Nullable private OfflineCache offline;
    /** Prefetch of the next queued track in progress (cancelled when the item changes). */
    @Nullable private volatile androidx.media3.datasource.cache.CacheWriter prefetch;

    private String lastStatus = "";
    private String buttonsKey = "";
    @Nullable private String currentUid;
    @Nullable private String retriedUid;
    /** Consecutive failed tracks skipped automatically; playback stops after MAX_AUTO_SKIPS. */
    private int errorStreak;
    private static final int MAX_AUTO_SKIPS = 2;
    /** A song stopped by a lost connection, started again when the network is back. */
    private final ResumeRule resume = new ResumeRule();
    private final Runnable resumeTask = this::tryResume;
    private final Runnable resumeGiveUp = this::giveUpResume;
    @Nullable private ConnectivityManager.NetworkCallback networkWatch;
    private boolean externalQueuePending;
    private boolean shuffleOn;
    private String contextName = "";
    /** What it plays from (type, id, name), as the app tells it. */
    @Nullable private JSONObject context;
    /** Which part of the queue each song belongs to, by uid. */
    private final Map<String, PlayOrder.Entry> order = new HashMap<>();
    /** The queue changed here while the screen was not in charge: it has to take it when it comes back. */
    private boolean changedHere;
    @Nullable private ConnectLink connect;
    /** Song whose full data has been asked for, to show it in the other devices. */
    private String askedTrack = "";
    /** Commands that look songs up, in the order they came. */
    private final java.util.concurrent.ExecutorService lookups = Executors.newSingleThreadExecutor();
    /** The latest "play this" of another device; an older one still looking its songs up is dropped. */
    private int playSeq;
    private final java.util.concurrent.atomic.AtomicLong uidCounter = new java.util.concurrent.atomic.AtomicLong();

    /** The 10-band equalizer (see EqAudioProcessor); fed by the plugin's setEq and by the persisted state. */
    private final EqAudioProcessor eqProcessor = new EqAudioProcessor();

    // Levelling and automatic mix: the player's volume is the user's, times the level of the song, times the fade of the mix.
    private SoundPrefs sound = new SoundPrefs(true, false);
    private double userVolume = 1;
    /** How the songs of the queue sound, by track id. */
    private final Map<String, SongFacts> facts = new HashMap<>();
    /** The second player's own equalizer: a processor belongs to one audio sink. */
    private final EqAudioProcessor mixEq = new EqAudioProcessor();
    @Nullable private SongMixer mixer;
    private boolean karaoke;

    // Synced lyrics for the home-screen widgets (the car's lyric line was removed: it did not work in Android Auto).
    @Nullable private LrcParser lrc;
    private String lrcTrackId = "";
    private int lastLyricIdx = -2;

    // Home-screen widgets (see the widget package): state pushes and the large widget's lyric line.
    @Nullable private WidgetUpdater widgets;
    private String widgetLine = "";
    private String widgetPrev = "";
    private String widgetNext = "";
    private String widgetNext2 = "";
    /** Fires exactly when the next lyric line starts (the 1 s ticker alone would show it up to a second late). */
    private final Runnable lyricTick = this::pushLyricTick;
    private final Runnable widgetPush = () -> pushWidgets(false);

    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            tick();
            ExoPlayer p = player;
            if (p != null && p.getPlayWhenReady() && p.getPlaybackState() != Player.STATE_ENDED && p.getPlaybackState() != Player.STATE_IDLE) {
                main.postDelayed(this, TICK_MS);
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        try {
            api = NocturneApi.get(this);
            library = new Library(api);
            library.setDownloads(() -> DownloadsController.get(this).completedTracks());
            reporter = new PlayReporter(this, api);
            api.setListener(session -> {
                // The refresh token rotated: tell the WebView so it does not keep a dead one.
                try {
                    JSONObject e = new JSONObject().put("type", "auth").put("session", session.toJson());
                    EventHub.emit(e);
                } catch (JSONException ignored) {
                    /* never */
                }
            });
            // Playback reads through the shared SimpleCache (key = track id): what is played is cached as it
            // streams (no second download), and a cached track plays with no network. Signed URLs are only
            // resolved on a cache miss.
            offline = OfflineCache.get(this);
            final androidx.media3.datasource.cache.CacheDataSource.Factory dataSources = offline.dataSources();
            // Equalizer: a custom AudioProcessor inside the DefaultAudioSink. Its last state is persisted natively
            // (EqPrefs) so it applies on a cold start (app closed, Android Auto) before any JS runs.
            EqPrefs.State eq = EqPrefs.load(this);
            eqProcessor.setState(eq);
            mixEq.setState(eq);
            sound = SoundPrefs.load(this);
            ExoPlayer p = new ExoPlayer.Builder(this, renderersWith(eqProcessor))
                .setMediaSourceFactory(new DefaultMediaSourceFactory(dataSources))
                .setAudioAttributes(MUSIC_ATTRS, /* handleAudioFocus= */ true)
                .setHandleAudioBecomingNoisy(true)
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .setLoadControl(fastStartLoadControl())
                .build();
            restoreSession(p);
            p.addListener(new PlayerEvents());
            player = p;
            mixer = new SongMixer(main, p, new SongMixer.Host() {
                @Override
                public MixPlan plan() {
                    return nextMix();
                }

                @Override
                public float volumeOf(MediaItem item) {
                    return songVolume(item);
                }

                @Override
                public void volumeChanged() {
                    applyVolume();
                }

                @Override
                public ExoPlayer newPlayer() {
                    // No audio focus of its own: it only sounds while the main one has it.
                    return new ExoPlayer.Builder(NocturneMediaService.this, renderersWith(mixEq))
                        .setMediaSourceFactory(new DefaultMediaSourceFactory(dataSources))
                        .setAudioAttributes(MUSIC_ATTRS, /* handleAudioFocus= */ false)
                        .setLoadControl(fastStartLoadControl())
                        .build();
                }
            });
            applyVolume();

            Bundle extras = new Bundle();
            extras.putBoolean(MediaConstants.EXTRAS_KEY_SLOT_RESERVATION_SEEK_TO_PREV, true);
            extras.putBoolean(MediaConstants.EXTRAS_KEY_SLOT_RESERVATION_SEEK_TO_NEXT, true);
            remotePlayer = new RemoteControlPlayer(p, new RemoteControlPlayer.Sink() {
                @Override
                public void volume(double v) {
                    emitRemote(new JSONObject(), "remoteVolume", "volume", v);
                }

                @Override
                public void muted(boolean m) {
                    emitRemote(new JSONObject(), "remoteMuted", "muted", m);
                }

                @Override
                public void transport(String action, long positionMs) {
                    try {
                        EventHub.emit(new JSONObject().put("type", "remoteTransport").put("action", action).put("position", positionMs / 1000.0));
                    } catch (JSONException ignored) {
                        /* never */
                    }
                }
            });
            MediaLibrarySession.Builder builder = new MediaLibrarySession.Builder(this, remotePlayer, new Callback())
                .setId("nocturne")
                .setSessionExtras(extras)
                .setMediaButtonPreferences(buttons());
            PendingIntent open = openAppIntent(this);
            if (open != null) builder.setSessionActivity(open);
            session = builder.build();

            DefaultMediaNotificationProvider provider = new DefaultMediaNotificationProvider.Builder(this)
                .setChannelId("nocturne_playback")
                .setChannelName(R.string.nocturne_media_channel_name)
                .build();
            provider.setSmallIcon(R.drawable.ic_stat_nocturne);
            setMediaNotificationProvider(provider);
            setListener(new Listener() {
                @Override
                public void onForegroundServiceStartNotAllowedException() {
                    // Android 12+ refused to promote us (app in background without an exemption).
                    AppLog.w(TAG, "foreground service start not allowed; media notification deferred");
                }
            });
            buttonsKey = buttonsKey();
            if (LyricsPref.get(this)) LyricsPref.set(this, false); // car lyric line retired
            reporter.flush();
            widgets = WidgetUpdater.get(this);
            connect = ConnectLink.get(this);
            connect.setPlayer(this);
            EventHub.attach(this);
            scheduleWidgets();
            networkWatch = NetMonitor.watch(this, online -> {
                if (online) main.post(() -> {
                    if (connect != null) connect.networkBack();
                    resume.networkBack();
                    scheduleResume();
                });
            });
        } catch (Throwable t) {
            AppLog.e(TAG, "media service setup failed", t);
        }
    }

    @Nullable
    @Override
    public MediaLibrarySession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return session;
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        super.onStartCommand(intent, flags, startId);
        ExoPlayer p = player;
        if (intent == null && (p == null || p.getMediaItemCount() == 0)) stopSelf();
        return START_NOT_STICKY;
    }

    /** Swiping the app away keeps music playing (it lives here now); an idle service just stops. */
    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        persistSession();
        ExoPlayer p = player;
        if (p == null || !p.getPlayWhenReady() || p.getMediaItemCount() == 0) {
            try {
                pauseAllPlayersAndStopSelf();
            } catch (Throwable t) {
                AppLog.w(TAG, "stop after task removal failed", t);
                stopSelf();
            }
        }
    }

    @Override
    public void onDestroy() {
        persistSession();
        main.removeCallbacks(widgetPush);
        pushWidgets(true); // the widgets keep showing the last song, paused (play restores the session)
        if (connect != null) connect.setPlayer(null);
        connect = null;
        EventHub.detach(this);
        EventHub.dropPending();
        NetMonitor.unwatch(this, networkWatch);
        main.removeCallbacksAndMessages(null);
        finishListen();
        if (api != null) api.setListener(null);
        MediaLibrarySession s = session;
        session = null;
        SongMixer m = mixer;
        mixer = null;
        ExoPlayer p = player;
        player = null;
        try {
            if (m != null) m.release();
            if (s != null) s.release();
            if (p != null) p.release();
        } catch (Throwable t) {
            AppLog.e(TAG, "release failed", t);
        }
        cancelPrefetch();
        lookups.shutdownNow();
        io.shutdown();
        super.onDestroy();
    }

    // ---------------------------------------------------------------------------------------------
    // Commands from the WebView (main thread)
    // ---------------------------------------------------------------------------------------------

    /** Aligns the ExoPlayer playlist with the WebView's queue; keeps the current item playing when it is still there. */
    void cmdSetQueue(QueueIn in, int index, @Nullable Boolean play, long startMs, boolean reset) {
        ExoPlayer p = player;
        List<MediaItem> itemsIn = in.items;
        Map<String, SongFacts> heard = in.facts;
        if (p == null || itemsIn.isEmpty()) return;
        if (changedHere && play == null) {
            // A retouch of a queue that is no longer the one here: the screen takes this one first.
            emitQueue();
            return;
        }
        order.clear();
        order.putAll(in.order);
        context = in.context;
        contextName = "";
        changedHere = false;
        p.setShuffleModeEnabled(false); // the order that comes is the one to play
        if (facts.size() > MAX_FACTS) facts.clear();
        facts.putAll(heard);
        final List<MediaItem> items = withOfflineArt(itemsIn);
        int target = Math.min(Math.max(0, index), items.size() - 1);
        String targetUid = items.get(target).mediaId;
        MediaItem cur = p.getCurrentMediaItem();
        int curInNew = cur == null ? -1 : indexOfId(items, cur.mediaId);
        if (curInNew >= 0) {
            if (!sameIds(p, items)) alignAround(p, items, curInNew);
            assert cur != null;
            if (!targetUid.equals(cur.mediaId)) {
                int at = indexInPlayer(p, targetUid);
                if (at >= 0) p.seekTo(at, startMs);
            } else if (reset) {
                p.seekTo(startMs);
            }
        } else {
            p.setMediaItems(items, target, startMs);
        }
        if (play != null) p.setPlayWhenReady(play);
        if (p.getPlaybackState() == Player.STATE_IDLE) p.prepare();
        lastStatus = "";
        emitState();
        refreshButtons();
        startTicker();
        persistSession();
        scheduleWidgets();
    }

    /** A queue as the app sends it. */
    static final class QueueIn {
        final List<MediaItem> items = new ArrayList<>();
        final Map<String, SongFacts> facts = new HashMap<>();
        final Map<String, PlayOrder.Entry> order = new HashMap<>();
        @Nullable JSONObject context;
    }

    void cmdPlay() {
        ExoPlayer p = player;
        if (p == null || p.getMediaItemCount() == 0) return;
        if (p.getPlaybackState() == Player.STATE_ENDED) p.seekTo(p.getCurrentMediaItemIndex(), 0);
        p.setPlayWhenReady(true);
        if (p.getPlaybackState() == Player.STATE_IDLE) p.prepare();
        startTicker();
    }

    void cmdPause() {
        ExoPlayer p = player;
        if (p != null) p.setPlayWhenReady(false);
    }

    void cmdSeek(double seconds) {
        ExoPlayer p = player;
        if (p == null || p.getMediaItemCount() == 0) return;
        p.seekTo(Math.max(0, (long) (seconds * 1000)));
        emitPosition();
    }

    private static void emitRemote(JSONObject e, String type, String key, Object value) {
        try {
            EventHub.emit(e.put("type", type).put(key, value));
        } catch (JSONException ignored) {
            /* never */
        }
    }

    /**
     * Starts / updates / stops mirroring the Connect device this phone controls ({@code null} or
     * {@code active:false} = local again). See {@link RemoteControlPlayer}.
     */
    void cmdSetRemoteControl(@Nullable JSONObject o) {
        RemoteControlPlayer rp = remotePlayer;
        if (rp == null) return;
        if (o == null || !o.optBoolean("active", false)) {
            rp.clearRemote();
            tellConnect();
            return;
        }
        if (connect != null) connect.playing(true); // keeps in touch with the device it controls
        resume.cancel();
        JSONObject t = o.optJSONObject("track");
        String name = o.optString("deviceName", "");
        rp.setRemote(new RemoteControlPlayer.Remote(
            name.isEmpty() ? "Nocturne" : name,
            o.optDouble("volume", 1.0),
            o.optBoolean("muted", false),
            o.optString("status", "idle"),
            (long) (Math.max(0, o.optDouble("position", 0.0)) * 1000),
            (long) (Math.max(0, o.optDouble("duration", 0.0)) * 1000),
            t == null || t.optString("id", "").isEmpty() ? null : t.optString("id"),
            t == null ? "" : t.optString("title", ""),
            t == null ? "" : t.optString("artist", ""),
            t == null ? "" : t.optString("album", ""),
            t == null ? "" : t.optString("artworkUrl", "")));
    }

    private static final AudioAttributes MUSIC_ATTRS =
        new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build();

    /**
     * Karaoke on: the WebView plays the instrumental itself and takes the audio focus, which made ExoPlayer (the
     * muted clock) pause half a second in. While karaoke is on the player ignores audio focus; off restores it.
     */
    void cmdSetKaraoke(boolean on) {
        ExoPlayer p = player;
        karaoke = on;
        if (on && mixer != null) mixer.cancel();
        if (p != null) p.setAudioAttributes(MUSIC_ATTRS, /* handleAudioFocus= */ !on);
    }

    void cmdSetVolume(double volume) {
        userVolume = Math.min(1, Math.max(0, volume));
        applyVolume();
    }

    /** Applies the "same volume" and "automatic mix" settings (the plugin has saved them). */
    void cmdSetSound(SoundPrefs prefs) {
        sound = prefs;
        if (!prefs.automix && mixer != null) mixer.cancel();
        applyVolume();
    }

    /** The sink with an equalizer in it; its state is persisted natively, so it also applies with the app closed. */
    private DefaultRenderersFactory renderersWith(EqAudioProcessor eq) {
        final Context appCtx = this;
        return new DefaultRenderersFactory(this) {
            @Override
            protected AudioSink buildAudioSink(Context context, boolean enableFloatOutput, boolean enableAudioTrackPlaybackParams) {
                return new DefaultAudioSink.Builder(appCtx)
                    .setEnableFloatOutput(enableFloatOutput)
                    .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                    .setAudioProcessors(new AudioProcessor[] {eq})
                    .build();
            }
        };
    }

    /** What is known of how a song sounds: the server's last word, or what came with the queue. */
    @Nullable
    private SongFacts factsOf(MediaItem item) {
        String id = trackIdOf(item);
        SongFacts known = facts.get(id);
        JSONObject fresher = api == null ? null : api.sound(id);
        if (fresher == null) return known;
        try {
            return known == null ? SongFacts.fromMix(new JSONObject().put("sound", fresher)) : known.withSound(fresher);
        } catch (JSONException e) {
            return known;
        }
    }

    private float songVolume(MediaItem item) {
        SongFacts f = sound.levelling ? factsOf(item) : null;
        return (float) Math.min(1, userVolume * (f == null ? 1 : Math.pow(10, f.gain / 20)));
    }

    private void applyVolume() {
        ExoPlayer p = player;
        if (p == null) return;
        MediaItem cur = p.getCurrentMediaItem();
        float base = cur == null ? (float) userVolume : songVolume(cur);
        p.setVolume(base * (mixer == null ? 1 : mixer.fade()));
    }

    /** The mix into the next song, or null when it is not wanted or possible. */
    @Nullable
    private MixPlan nextMix() {
        ExoPlayer p = player;
        if (p == null || !sound.automix || karaoke || p.getRepeatMode() == Player.REPEAT_MODE_ONE || p.getPauseAtEndOfMediaItems()) return null;
        MediaItem cur = p.getCurrentMediaItem();
        int next = p.getNextMediaItemIndex();
        return cur == null || next == C.INDEX_UNSET ? null : MixPlan.of(factsOf(cur), factsOf(p.getMediaItemAt(next)));
    }

    void cmdSetRepeat(String mode) {
        ExoPlayer p = player;
        if (p == null) return;
        p.setRepeatMode("one".equals(mode) ? Player.REPEAT_MODE_ONE : "all".equals(mode) ? Player.REPEAT_MODE_ALL : Player.REPEAT_MODE_OFF);
    }

    void cmdSetShuffleFlag(boolean on) {
        shuffleOn = on;
        refreshButtons();
        persistSession();
    }

    void cmdSetPauseAtEnd(boolean on) {
        ExoPlayer p = player;
        if (p != null) p.setPauseAtEndOfMediaItems(on);
    }

    void cmdStop() {
        ExoPlayer p = player;
        if (p == null) return;
        finishListen();
        p.stop();
        p.clearMediaItems();
        trackJson.clear();
        currentUid = null;
        lastStatus = "";
        SessionStore.clear(this);
        pushWidgets(true);
        emitState();
        refreshButtons();
        try {
            pauseAllPlayersAndStopSelf();
        } catch (Throwable t) {
            AppLog.w(TAG, "stop failed", t);
        }
    }

    void cmdSetLiked(String trackId, boolean liked) {
        if (liked) likedIds.add(trackId);
        else likedIds.remove(trackId);
        refreshButtons();
        scheduleWidgets();
    }

    /** Heart button of a home-screen widget. */
    void cmdWidgetLike() {
        toggleLike();
    }

    /** Widgets were added or removed: a new large widget needs the lyrics, and everything a fresh push. */
    void onWidgetsChanged() {
        if (lrc == null && wantLyrics()) loadLyricsForCurrent();
        scheduleWidgets();
    }

    /** Applies (and persists) the equalizer state; safe at any time, also while audio is playing. */
    void cmdSetEq(EqPrefs.State state) {
        EqPrefs.save(this, state);
        boolean before = eqProcessor.isActive();
        eqProcessor.setState(state);
        mixEq.setState(state);
        // The processor is only in the audio pipeline while it has work to do; a seek to the current position
        // makes ExoPlayer rebuild the pipeline when that changes.
        ExoPlayer p = player;
        if (p != null && p.getMediaItemCount() > 0 && before != eqProcessor.isActive()) p.seekTo(p.getCurrentMediaItemIndex(), Math.max(0, p.getCurrentPosition()));
    }

    /** Retired (the car's lyric line did not work in Android Auto): only clears a line left by older versions. */
    void cmdSetLyricsEnabled(boolean enabled) {
        LyricsPref.set(this, false);
        setLyricLine("");
    }

    /** The queue as native sees it (the WebView adopts it when the car started playback). */
    @Nullable
    JSONObject snapshot() {
        ExoPlayer p = player;
        if (p == null || p.getMediaItemCount() == 0) return null;
        try {
            JSONArray items = new JSONArray();
            for (int i = 0; i < p.getMediaItemCount(); i++) {
                MediaItem it = p.getMediaItemAt(i);
                JSONObject o = new JSONObject()
                    .put("uid", it.mediaId)
                    .put("trackId", trackIdOf(it))
                    .put("title", String.valueOf(it.mediaMetadata.title == null ? "" : it.mediaMetadata.title))
                    .put("artist", String.valueOf(it.mediaMetadata.artist == null ? "" : it.mediaMetadata.artist))
                    .put("album", String.valueOf(it.mediaMetadata.albumTitle == null ? "" : it.mediaMetadata.albumTitle))
                    .put("artworkUrl", it.mediaMetadata.artworkUri == null ? "" : it.mediaMetadata.artworkUri.toString())
                    .put("duration", it.mediaMetadata.durationMs == null ? 0 : it.mediaMetadata.durationMs / 1000.0);
                String json = trackJson.get(it.mediaId);
                if (json != null) o.put("track", new JSONObject(json));
                SongFacts heard = factsOf(it);
                if (heard != null) o.put("mix", heard.toMix());
                PlayOrder.Entry part = order.get(it.mediaId);
                if (part != null) {
                    if (part.queued) o.put("queued", true);
                    if (part.autoplay) o.put("autoplay", true);
                    if (part.place >= 0) o.put("place", part.place);
                }
                items.put(o);
            }
            return new JSONObject()
                .put("items", items)
                .put("index", p.getCurrentMediaItemIndex())
                .put("position", p.getCurrentPosition() / 1000.0)
                .put("playing", p.getPlayWhenReady())
                .put("repeat", repeatName(p.getRepeatMode()))
                .put("shuffle", shuffleOn)
                .put("contextName", contextName)
                .put("context", context == null ? JSONObject.NULL : context);
        } catch (JSONException e) {
            return null;
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Session persistence (survives app close, process death and reboot)
    // ---------------------------------------------------------------------------------------------

    /** Saves the queue, index, position, repeat and shuffle. Cheap enough to call on every event. */
    private void persistSession() {
        ExoPlayer p = player;
        if (p == null || p.getMediaItemCount() == 0) return;
        lastPersistAt = System.currentTimeMillis();
        JSONObject snap = snapshot();
        if (snap != null) SessionStore.save(this, snap);
    }

    private static List<MediaItem> itemsOf(SessionStore.Restored r, Map<String, String> json) {
        List<MediaItem> items = new ArrayList<>();
        for (SessionStore.Entry e : r.entries) {
            items.add(new MediaItem.Builder()
                .setMediaId(e.uid)
                .setUri(trackUri(e.trackId))
                .setMediaMetadata(songMeta(e.title, e.artist, e.album, e.artworkUrl, e.durationMs).build())
                .build());
            if (e.trackJson != null) json.put(e.uid, e.trackJson);
        }
        return items;
    }

    /** Loads the saved session into the (idle) player, paused: the user presses play to continue. */
    /** Starts after 1 s of audio (default 2.5 s): a tap plays sooner on mobile data. Rebuffers keep the safer 2.5 s. */
    private static androidx.media3.exoplayer.LoadControl fastStartLoadControl() {
        return new androidx.media3.exoplayer.DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                androidx.media3.exoplayer.DefaultLoadControl.DEFAULT_MIN_BUFFER_MS,
                androidx.media3.exoplayer.DefaultLoadControl.DEFAULT_MAX_BUFFER_MS,
                1000,
                androidx.media3.exoplayer.DefaultLoadControl.DEFAULT_BUFFER_FOR_PLAYBACK_AFTER_REBUFFER_MS)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build();
    }

    private void rememberFacts(SessionStore.Restored r) {
        for (SessionStore.Entry e : r.entries) if (e.facts != null) facts.put(e.trackId, e.facts);
    }

    private void restoreOrder(SessionStore.Restored r) {
        contextName = r.contextName;
        context = r.context;
        shuffleOn = r.shuffle;
        order.clear();
        for (SessionStore.Entry e : r.entries) order.put(e.uid, e.order);
    }

    private void restoreSession(ExoPlayer p) {
        try {
            SessionStore.Restored r = SessionStore.parse(SessionStore.load(this));
            if (r == null) return;
            Map<String, String> json = new HashMap<>();
            List<MediaItem> items = itemsOf(r, json);
            trackJson.putAll(json);
            rememberFacts(r);
            restoreOrder(r);
            p.setRepeatMode("one".equals(r.repeat) ? Player.REPEAT_MODE_ONE : "all".equals(r.repeat) ? Player.REPEAT_MODE_ALL : Player.REPEAT_MODE_OFF);
            p.setMediaItems(items, r.index, r.positionMs);
            p.setPlayWhenReady(false);
            MediaItem cur = items.get(r.index);
            currentUid = cur.mediaId;
            long dur = cur.mediaMetadata.durationMs == null ? 0 : cur.mediaMetadata.durationMs;
            listen.start(trackIdOf(cur), dur, System.currentTimeMillis());
            String curJson = json.get(cur.mediaId);
            if (curJson != null && new JSONObject(curJson).optBoolean("liked", false)) likedIds.add(trackIdOf(cur)); // the widget heart may have changed it
        } catch (Throwable t) {
            AppLog.w(TAG, "session restore failed", t);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Player events -> WebView
    // ---------------------------------------------------------------------------------------------

    private final class PlayerEvents implements Player.Listener {
        @Override
        public void onPlaybackStateChanged(int state) {
            if (state == Player.STATE_READY) {
                retriedUid = null;
                resume.cancel();
                applyVolume(); // its level may have come with its address
            }
            emitState();
            startTicker();
            scheduleWidgets();
        }

        @Override
        public void onIsPlayingChanged(boolean isPlaying) {
            emitState();
            startTicker();
            scheduleWidgets();
        }

        @Override
        public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
            if (!playWhenReady) {
                resume.cancel();
                if (mixer != null) mixer.cancel();
            }
            persistSession();
            emitState();
            startTicker();
            scheduleWidgets();
        }

        @Override
        public void onMediaItemTransition(@Nullable MediaItem item, int reason) {
            resume.songChanged(item == null ? "" : item.mediaId);
            if (mixer != null) mixer.songChanged(item);
            applyVolume();
            persistSession();
            if (item == null) {
                finishListen();
                currentUid = null;
                return;
            }
            if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT && item.mediaId.equals(currentUid)) return;
            finishListen();
            currentUid = item.mediaId;
            ExoPlayer p = player;
            long dur = item.mediaMetadata.durationMs == null ? 0 : item.mediaMetadata.durationMs;
            listen.start(trackIdOf(item), dur, System.currentTimeMillis());
            if (p != null) listen.tick(Math.max(0, p.getCurrentPosition()), false);
            lastLyricIdx = -2;
            widgetLine = widgetPrev = widgetNext = widgetNext2 = "";
            main.removeCallbacks(lyricTick);
            loadLyricsForCurrent();
            onTrackStarted(item);
            tellConnect();
            refreshButtons();
            scheduleWidgets();
            try {
                EventHub.emit(new JSONObject().put("type", "index").put("uid", item.mediaId));
            } catch (JSONException ignored) {
                /* never */
            }
        }

        @Override
        public void onTimelineChanged(@NonNull Timeline timeline, int reason) {
            if (reason == Player.TIMELINE_CHANGE_REASON_PLAYLIST_CHANGED) {
                persistSession();
                scheduleWidgets();
                tellConnect();
            }
            if (externalQueuePending && reason == Player.TIMELINE_CHANGE_REASON_PLAYLIST_CHANGED) {
                externalQueuePending = false;
                main.post(NocturneMediaService.this::emitQueue);
            }
        }

        @Override
        public void onPositionDiscontinuity(@NonNull Player.PositionInfo oldPosition, @NonNull Player.PositionInfo newPosition, int reason) {
            if (reason != Player.DISCONTINUITY_REASON_SEEK) return;
            if (mixer != null && oldPosition.mediaItemIndex == newPosition.mediaItemIndex) mixer.cancel();
            emitPosition();
            tellConnect();
        }

        @Override
        public void onPlaybackSuppressionReasonChanged(int reason) {
            // Another app sounds for a moment: the end of the last song must not go on over it.
            if (reason != Player.PLAYBACK_SUPPRESSION_REASON_NONE && mixer != null) mixer.cancel();
        }

        @Override
        public void onRepeatModeChanged(int repeatMode) {
            refreshButtons();
            persistSession();
            tellConnect();
        }

        @Override
        public void onPlayerError(@NonNull PlaybackException error) {
            ExoPlayer p = player;
            if (p == null) return;
            if (mixer != null) mixer.cancel();
            MediaItem cur = p.getCurrentMediaItem();
            boolean connection = ResumeRule.isConnectionError(error.errorCode, httpStatus(error));
            if (resume.attemptFailed()) {
                if (connection) {
                    scheduleResume(); // same song again later, without skipping
                    return;
                }
                resume.cancel();
            }
            if (cur != null && !cur.mediaId.equals(retriedUid) && api != null && NetMonitor.isOnline(NocturneMediaService.this)) {
                // Signed URLs expire: fetch a fresh one once and resume where we were.
                retriedUid = cur.mediaId;
                api.invalidateStream(trackIdOf(cur));
                long pos = Math.max(0, p.getCurrentPosition());
                p.seekTo(p.getCurrentMediaItemIndex(), pos);
                p.prepare();
                return;
            }
            retriedUid = null;
            Throwable cause = error.getCause();
            AppLog.w("NocturneMedia", "playback error " + error.getErrorCodeName() + " (" + error.errorCode + "): " + error.getMessage()
                + (cause != null ? " / cause: " + cause.getClass().getSimpleName() + ": " + cause.getMessage() : ""));
            if (connection && cur != null) {
                // Not the song's fault: never skip to another one that needs the server too.
                int stored = p.getPlayWhenReady() ? nextPlayableIndex(p, false) : C.INDEX_UNSET;
                boolean waiting = stored == C.INDEX_UNSET && p.getPlayWhenReady();
                emitError(error, waiting);
                if (stored != C.INDEX_UNSET) {
                    p.seekTo(stored, 0);
                    p.prepare();
                } else if (waiting) {
                    // The play intent stays, so a real pause can be told apart.
                    waitForServer(cur.mediaId);
                }
                return;
            }
            errorStreak++;
            emitError(error, false);
            if (errorStreak > MAX_AUTO_SKIPS) {
                // Something systematic is wrong: stop instead of racing through the whole queue.
                p.pause();
                return;
            }
            int target = nextPlayableIndex(p, NetMonitor.isOnline(NocturneMediaService.this));
            if (target != C.INDEX_UNSET) {
                p.seekTo(target, 0);
                p.prepare();
            }
        }
    }

    private void emitError(PlaybackException error, boolean waiting) {
        try {
            JSONObject e = new JSONObject().put("type", "error").put("message", getString(R.string.nocturne_media_error) + " (" + error.getErrorCodeName() + ")");
            if (waiting) e.put("waiting", true);
            EventHub.emit(e);
        } catch (JSONException ignored) {
            /* never */
        }
    }

    /** HTTP status behind a playback error, 0 when no server answered. */
    private static int httpStatus(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof HttpDataSource.InvalidResponseCodeException) return ((HttpDataSource.InvalidResponseCodeException) t).responseCode;
            if (t instanceof NocturneApi.HttpException) return ((NocturneApi.HttpException) t).status;
            if (t instanceof NocturneApi.AuthException) return 401;
        }
        return 0;
    }

    private long resumeDelayMs() {
        ExoPlayer p = player;
        if (p == null || p.getPlaybackState() != Player.STATE_IDLE) return -1;
        MediaItem cur = p.getCurrentMediaItem();
        boolean remote = remotePlayer != null && remotePlayer.isRemote();
        return resume.nextDelayMs(cur == null ? "" : cur.mediaId, p.getPlayWhenReady(), remote, SystemClock.elapsedRealtime());
    }

    private void waitForServer(String uid) {
        resume.failed(uid, SystemClock.elapsedRealtime());
        main.removeCallbacks(resumeGiveUp);
        main.postDelayed(resumeGiveUp, ResumeRule.WINDOW_MS);
        // The network may be fine and only the server away: do not wait for onAvailable.
        scheduleResume();
    }

    /** Nothing worked in the whole window: the notification must stop saying it is playing. */
    private void giveUpResume() {
        ExoPlayer p = player;
        if (p != null && resume.expired(SystemClock.elapsedRealtime())) p.pause();
    }

    private void scheduleResume() {
        main.removeCallbacks(resumeTask);
        long delay = resumeDelayMs();
        if (delay >= 0) main.postDelayed(resumeTask, delay);
    }

    private void tryResume() {
        ExoPlayer p = player;
        // Still offline: wait for the next onAvailable without spending an attempt.
        if (p == null || api == null || resumeDelayMs() < 0 || !NetMonitor.isOnline(this)) return;
        MediaItem cur = p.getCurrentMediaItem();
        if (cur == null) return;
        resume.attemptStarted();
        api.invalidateStream(trackIdOf(cur));
        p.seekTo(p.getCurrentMediaItemIndex(), Math.max(0, p.getCurrentPosition()));
        p.prepare();
    }

    /**
     * The item to skip to after an error: the next one; when the server cannot be reached, the next one
     * that is fully cached (any other can only fail again), so a playlist plays through what is available.
     */
    private int nextPlayableIndex(ExoPlayer p, boolean reachable) {
        int cur = p.getCurrentMediaItemIndex();
        OfflineCache oc = offline;
        for (int i = cur + 1; i < p.getMediaItemCount(); i++) {
            if (reachable || (oc != null && oc.isFullyCached(trackIdOf(p.getMediaItemAt(i))))) return i;
        }
        return C.INDEX_UNSET;
    }

    private static String statusOf(ExoPlayer p) {
        int st = p.getPlaybackState();
        if (p.getMediaItemCount() == 0) return "idle";
        if (st == Player.STATE_ENDED) return "ended";
        if (p.getPlayWhenReady() && st == Player.STATE_BUFFERING) return "buffering";
        return p.isPlaying() ? "playing" : "paused";
    }

    private static long durationMsOf(ExoPlayer p) {
        long d = p.getDuration();
        if (d != C.TIME_UNSET && d > 0) return d;
        MediaItem cur = p.getCurrentMediaItem();
        return cur == null || cur.mediaMetadata.durationMs == null ? 0 : cur.mediaMetadata.durationMs;
    }

    /** What is sounding, without the queue: cheap enough to ask for every time the app comes back to the screen. */
    @Nullable
    JSONObject nowPlaying() {
        ExoPlayer p = player;
        MediaItem cur = p == null ? null : p.getCurrentMediaItem();
        if (cur == null) return null;
        try {
            return new JSONObject()
                .put("uid", cur.mediaId)
                .put("count", p.getMediaItemCount())
                .put("changed", changedHere)
                .put("status", statusOf(p))
                .put("position", Math.max(0, p.getCurrentPosition()) / 1000.0)
                .put("duration", durationMsOf(p) / 1000.0);
        } catch (JSONException e) {
            return null;
        }
    }

    private void emitState() {
        ExoPlayer p = player;
        if (p == null) return;
        tellConnect();
        String s = statusOf(p);
        if (s.equals(lastStatus)) return;
        lastStatus = s;
        try {
            EventHub.emit(new JSONObject().put("type", "state").put("status", s));
        } catch (JSONException ignored) {
            /* never */
        }
        if ("ended".equals(s)) finishListen();
    }

    private void emitPosition() {
        ExoPlayer p = player;
        if (p == null || p.getMediaItemCount() == 0) return;
        long d = durationMsOf(p);
        try {
            EventHub.emit(new JSONObject().put("type", "position").put("position", Math.max(0, p.getCurrentPosition()) / 1000.0).put("duration", d / 1000.0));
        } catch (JSONException ignored) {
            /* never */
        }
    }

    private void emitQueue() {
        JSONObject snap = snapshot();
        if (snap == null) return;
        try {
            EventHub.emit(new JSONObject().put("type", "queue").put("snapshot", snap));
        } catch (JSONException ignored) {
            /* never */
        }
    }

    private void startTicker() {
        main.removeCallbacks(ticker);
        ExoPlayer p = player;
        if (p != null && p.getPlayWhenReady() && p.getMediaItemCount() > 0 && p.getPlaybackState() != Player.STATE_ENDED) {
            main.postDelayed(ticker, TICK_MS);
        }
    }

    private void tick() {
        ExoPlayer p = player;
        if (p == null || p.getMediaItemCount() == 0) return;
        long pos = Math.max(0, p.getCurrentPosition());
        long d = p.getDuration();
        if (d != C.TIME_UNSET && d > 0) listen.setDuration(d);
        listen.tick(pos, p.isPlaying());
        if (mixer != null) mixer.tick();
        if (connect != null) connect.tick();
        if (p.isPlaying() && pos > 3000) errorStreak = 0;
        emitPosition();
        if (System.currentTimeMillis() - lastPersistAt >= PERSIST_MS) persistSession();
        pushLyricTick();
    }

    /** Progress + lyric lines of the large and lyrics widgets; schedules itself for the next line's exact start. */
    private void pushLyricTick() {
        main.removeCallbacks(lyricTick);
        ExoPlayer p = player;
        WidgetUpdater w = widgets;
        if (p == null || w == null || p.getMediaItemCount() == 0 || !w.hasLyrics()) return;
        long pos = Math.max(0, p.getCurrentPosition());
        int idx = -2;
        LrcParser l = lrc;
        if (l != null && lrcTrackId.equals(currentTrackId())) {
            idx = l.lineAt(pos);
            widgetLine = idx < 0 ? "" : l.line(idx);
            widgetPrev = idx < 1 ? "" : l.line(idx - 1);
            widgetNext = l.line(idx + 1);
            widgetNext2 = l.line(idx + 2);
            long nextAt = l.timeAt(idx + 1);
            float speed = p.getPlaybackParameters().speed;
            if (p.isPlaying() && nextAt > pos && speed > 0) {
                long delay = (long) ((nextAt - pos) / speed) + 20;
                if (delay < TICK_MS) main.postDelayed(lyricTick, Math.max(30, delay));
            }
        }
        w.pushTick(widgetState(false), idx);
    }

    private void finishListen() {
        ListenTracker.Listen l = listen.finish();
        if (l != null && reporter != null) reporter.report(l);
    }

    // ---------------------------------------------------------------------------------------------
    // Lyrics line (optional)
    // ---------------------------------------------------------------------------------------------

    @Nullable
    private String currentTrackId() {
        ExoPlayer p = player;
        MediaItem cur = p == null ? null : p.getCurrentMediaItem();
        return cur == null ? null : trackIdOf(cur);
    }

    private void loadLyricsForCurrent() {
        lrc = null;
        lrcTrackId = "";
        final String id = currentTrackId();
        final NocturneApi a = api;
        if (!wantLyrics() || id == null || a == null || !a.hasSession()) return;
        io.execute(() -> {
            try {
                JSONObject o = OfflineMeta.lyrics(this, id);
                if (o == null) o = a.getJson("/v1/tracks/" + NocturneApi.pathId(id) + "/lyrics");
                String synced = o.isNull("synced") ? "" : o.optString("synced", "");
                if (synced.isEmpty()) return;
                final LrcParser parsed = LrcParser.parse(synced, o.optLong("offsetMs", 0));
                main.post(() -> {
                    if (wantLyrics() && id.equals(currentTrackId()) && !parsed.isEmpty()) {
                        lrc = parsed;
                        lrcTrackId = id;
                        lastLyricIdx = -2;
                        scheduleWidgets();
                    }
                });
            } catch (Throwable ignored) {
                /* no lyrics: the subtitle stays empty */
            }
        });
    }

    /** A home-screen widget (large or lyrics) wants synced lyrics for the current song. */
    private boolean wantLyrics() {
        return widgets != null && widgets.hasLyrics();
    }

    // ---------------------------------------------------------------------------------------------
    // Home-screen widgets
    // ---------------------------------------------------------------------------------------------

    /** Coalesces bursts of player events into one widget update. */
    private void scheduleWidgets() {
        main.removeCallbacks(widgetPush);
        main.postDelayed(widgetPush, 150);
    }

    private void pushWidgets(boolean paused) {
        WidgetUpdater w = widgets;
        if (w == null) return;
        try {
            w.pushFull(widgetState(paused));
        } catch (Throwable t) {
            AppLog.w(TAG, "widget push failed", t);
        }
    }

    /** The now-playing state for the widgets (main thread). */
    private WidgetState widgetState(boolean forcePaused) {
        ExoPlayer p = player;
        if (p == null || p.getMediaItemCount() == 0) return WidgetState.EMPTY;
        MediaItem cur = p.getCurrentMediaItem();
        if (cur == null) return WidgetState.EMPTY;
        int st = p.getPlaybackState();
        boolean playing = !forcePaused && p.getPlayWhenReady() && (st == Player.STATE_READY || st == Player.STATE_BUFFERING);
        long dur = p.getDuration();
        if (dur == C.TIME_UNSET || dur <= 0) dur = cur.mediaMetadata.durationMs == null ? 0 : cur.mediaMetadata.durationMs;
        String id = trackIdOf(cur);
        WidgetState.Builder b = new WidgetState.Builder()
            .queue(true)
            .track(
                id,
                cur.mediaMetadata.title == null ? "" : cur.mediaMetadata.title.toString(),
                cur.mediaMetadata.artist == null ? "" : cur.mediaMetadata.artist.toString(),
                cur.mediaMetadata.artworkUri == null ? "" : cur.mediaMetadata.artworkUri.toString())
            .playing(playing)
            .liked(likedIds.contains(id))
            .position(Math.max(0, p.getCurrentPosition()), dur)
            .lyric(lrc != null && lrcTrackId.equals(id) ? widgetLine : "");
        if (lrc != null && lrcTrackId.equals(id)) b.lyricContext(widgetPrev, widgetNext, widgetNext2);
        int at = p.getCurrentMediaItemIndex();
        for (int i = at + 1; i < p.getMediaItemCount() && i <= at + 3; i++) {
            MediaItem it = p.getMediaItemAt(i);
            b.next(it.mediaMetadata.title == null ? "" : it.mediaMetadata.title.toString(), it.mediaMetadata.artist == null ? "" : it.mediaMetadata.artist.toString());
        }
        return b.build();
    }

    /** Puts the current lyric line in the session metadata subtitle (not an official Android Auto feature). */
    private void setLyricLine(String line) {
        ExoPlayer p = player;
        if (p == null) return;
        MediaItem cur = p.getCurrentMediaItem();
        if (cur == null) return;
        CharSequence now = cur.mediaMetadata.subtitle;
        String want = line == null || line.isEmpty() ? null : line;
        if ((now == null ? null : now.toString()) == null ? want == null : now.toString().equals(want)) return;
        MediaMetadata md = cur.mediaMetadata.buildUpon().setSubtitle(want).setDescription(want).build();
        p.replaceMediaItem(p.getCurrentMediaItemIndex(), cur.buildUpon().setMediaMetadata(md).build());
    }

    // ---------------------------------------------------------------------------------------------
    // Queue helpers
    // ---------------------------------------------------------------------------------------------

    private static int indexOfId(List<MediaItem> items, String id) {
        for (int i = 0; i < items.size(); i++) if (items.get(i).mediaId.equals(id)) return i;
        return -1;
    }

    private static int indexInPlayer(ExoPlayer p, String id) {
        for (int i = 0; i < p.getMediaItemCount(); i++) if (p.getMediaItemAt(i).mediaId.equals(id)) return i;
        return -1;
    }

    private static boolean sameIds(ExoPlayer p, List<MediaItem> items) {
        if (p.getMediaItemCount() != items.size()) return false;
        for (int i = 0; i < items.size(); i++) if (!p.getMediaItemAt(i).mediaId.equals(items.get(i).mediaId)) return false;
        return true;
    }

    /** Replaces everything around the current item without interrupting it. */
    private static void alignAround(ExoPlayer p, List<MediaItem> items, int curInNew) {
        int pc = p.getCurrentMediaItemIndex();
        int n = p.getMediaItemCount();
        if (pc + 1 < n) p.removeMediaItems(pc + 1, n);
        List<MediaItem> after = items.subList(curInNew + 1, items.size());
        if (!after.isEmpty()) p.addMediaItems(new ArrayList<>(after));
        if (pc > 0) p.removeMediaItems(0, pc);
        List<MediaItem> before = items.subList(0, curInNew);
        if (!before.isEmpty()) p.addMediaItems(0, new ArrayList<>(before));
    }

    static String trackIdOf(MediaItem item) {
        MediaItem.LocalConfiguration lc = item.localConfiguration;
        if (lc == null) return MediaIds.parse(item.mediaId).id;
        String seg = lc.uri.getLastPathSegment();
        return seg == null ? "" : seg;
    }

    static Uri trackUri(String trackId) {
        return new Uri.Builder().scheme("nocturne").authority("track").appendPath(trackId).build();
    }

    private String newUid() {
        return "n" + Long.toString(System.currentTimeMillis(), 36) + Long.toString(uidCounter.incrementAndGet(), 36);
    }

    private static MediaMetadata.Builder songMeta(String title, String artist, String album, String art, long durationMs) {
        MediaMetadata.Builder b = new MediaMetadata.Builder()
            .setTitle(title)
            .setArtist(artist)
            .setAlbumTitle(album)
            .setIsPlayable(true)
            .setIsBrowsable(false)
            .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC);
        if (durationMs > 0) b.setDurationMs(durationMs);
        if (art != null && !art.isEmpty()) b.setArtworkUri(Uri.parse(art));
        return b;
    }

    /** A queue entry from the WebView. */
    static MediaItem itemFromJs(JSONObject o) {
        String trackId = o.optString("trackId", "");
        return new MediaItem.Builder()
            .setMediaId(o.optString("uid", ""))
            .setUri(trackUri(trackId))
            .setMediaMetadata(
                songMeta(o.optString("title", ""), o.optString("artist", ""), o.optString("album", ""), o.optString("artworkUrl", ""), (long) (o.optDouble("duration", 0) * 1000)).build())
            .build();
    }

    private MediaItem queueItem(TrackInfo t) {
        return new MediaItem.Builder()
            .setMediaId(newUid())
            .setUri(trackUri(t.id))
            .setMediaMetadata(offlineArt(songMeta(t.title, t.artist, t.album, t.artUrl, t.durationMs), t.id).build())
            .build();
    }

    /** While offline the signed cover URL cannot load: embed the stored 512 px cover so the notification still has art. */
    private MediaMetadata.Builder offlineArt(MediaMetadata.Builder b, String trackId) {
        if (trackId.isEmpty() || NetMonitor.isOnline(this)) return b;
        java.io.File f = OfflineMeta.art(this, trackId);
        if (f == null || f.length() > 400 * 1024) return b;
        try (java.io.FileInputStream in = new java.io.FileInputStream(f)) {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            b.setArtworkData(out.toByteArray(), MediaMetadata.PICTURE_TYPE_FRONT_COVER);
        } catch (java.io.IOException ignored) {
            /* no cover offline */
        }
        return b;
    }

    private List<MediaItem> withOfflineArt(List<MediaItem> items) {
        if (NetMonitor.isOnline(this)) return items;
        List<MediaItem> out = new ArrayList<>(items.size());
        for (MediaItem it : items) {
            out.add(it.buildUpon().setMediaMetadata(offlineArt(it.mediaMetadata.buildUpon(), trackIdOf(it)).build()).build());
        }
        return out;
    }

    private final Runnable prefetchTask = this::runPrefetch;

    /** A track started playing: it becomes the most recent in the cache, its extras are stored, the next one is prefetched. */
    private void onTrackStarted(MediaItem item) {
        final String id = trackIdOf(item);
        OfflineCache oc = offline;
        final NocturneApi a = api;
        if (oc == null || id.isEmpty()) return;
        oc.evictor().touch(id);
        if (a != null && a.hasSession() && !OfflineMeta.has(this, id) && NetMonitor.isOnline(this)) {
            io.execute(() -> OfflineMeta.fetch(this, a, id));
        }
        cancelPrefetch();
        main.postDelayed(prefetchTask, 8000);
    }

    private void cancelPrefetch() {
        main.removeCallbacks(prefetchTask);
        androidx.media3.datasource.cache.CacheWriter w = prefetch;
        prefetch = null;
        if (w != null) w.cancel();
    }

    /** Warms the cache with the next queued track (Wi-Fi only unless the user allowed mobile data). */
    private void runPrefetch() {
        final ExoPlayer p = player;
        final OfflineCache oc = offline;
        if (p == null || oc == null || p.getMediaItemCount() == 0) return;
        int ni = p.getNextMediaItemIndex();
        if (ni == C.INDEX_UNSET) return;
        final String id = trackIdOf(p.getMediaItemAt(ni));
        if (id.isEmpty() || oc.isFullyCached(id) || !NetMonitor.isOnline(this)) return;
        if (OfflinePrefs.prefetchWifiOnly(this) && !NetMonitor.isUnmetered(this)) return;
        io.execute(() -> {
            try {
                androidx.media3.datasource.DataSpec spec = new androidx.media3.datasource.DataSpec.Builder().setUri(trackUri(id)).setKey(id).build();
                androidx.media3.datasource.cache.CacheWriter w =
                    new androidx.media3.datasource.cache.CacheWriter(oc.dataSources().createDataSourceForDownloading(), spec, null, null);
                prefetch = w;
                w.cache();
            } catch (Throwable t) {
                AppLog.w(TAG, "prefetch skipped: " + t.getClass().getSimpleName());
            } finally {
                prefetch = null;
            }
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Session buttons
    // ---------------------------------------------------------------------------------------------

    private boolean currentLiked() {
        String id = currentTrackId();
        return id != null && likedIds.contains(id);
    }

    private String buttonsKey() {
        ExoPlayer p = player;
        return (shuffleOn ? "S" : "s") + (p == null ? 0 : p.getRepeatMode());
    }

    private void refreshButtons() {
        MediaLibrarySession s = session;
        String key = buttonsKey();
        if (s == null || key.equals(buttonsKey)) return;
        buttonsKey = key;
        try {
            s.setMediaButtonPreferences(buttons());
        } catch (Throwable t) {
            AppLog.e(TAG, "setMediaButtonPreferences failed", t);
        }
    }

    private static String repeatName(int mode) {
        return mode == Player.REPEAT_MODE_ONE ? "one" : mode == Player.REPEAT_MODE_ALL ? "all" : "off";
    }

    /** Shuffle and Repeat, so Previous / Play-Pause / Next always keep their slots. */
    private ImmutableList<CommandButton> buttons() {
        ExoPlayer p = player;
        boolean shuffle = shuffleOn;
        int mode = p == null ? Player.REPEAT_MODE_OFF : p.getRepeatMode();
        CommandButton shuf = new CommandButton.Builder(shuffle ? CommandButton.ICON_SHUFFLE_ON : CommandButton.ICON_SHUFFLE_OFF)
            .setCustomIconResId(shuffle ? R.drawable.ic_media_shuffle_on : R.drawable.ic_media_shuffle_off)
            .setDisplayName(getString(shuffle ? R.string.nocturne_media_shuffle_on : R.string.nocturne_media_shuffle_off))
            .setSessionCommand(SHUFFLE)
            .build();
        int repeatIcon;
        int repeatRes;
        int repeatLabel;
        if (mode == Player.REPEAT_MODE_ALL) {
            repeatIcon = CommandButton.ICON_REPEAT_ALL;
            repeatRes = R.drawable.ic_media_repeat_all;
            repeatLabel = R.string.nocturne_media_repeat_all;
        } else if (mode == Player.REPEAT_MODE_ONE) {
            repeatIcon = CommandButton.ICON_REPEAT_ONE;
            repeatRes = R.drawable.ic_media_repeat_one;
            repeatLabel = R.string.nocturne_media_repeat_one;
        } else {
            repeatIcon = CommandButton.ICON_REPEAT_OFF;
            repeatRes = R.drawable.ic_media_repeat_off;
            repeatLabel = R.string.nocturne_media_repeat_off;
        }
        CommandButton repeat = new CommandButton.Builder(repeatIcon)
            .setCustomIconResId(repeatRes)
            .setDisplayName(getString(repeatLabel))
            .setSessionCommand(REPEAT)
            .build();
        // The heart is deliberately not a button: it took the slot of "Next" on Samsung's media panel.
        // (The LIKE command stays registered for controllers that send it, e.g. Android Auto custom UIs.)
        return ImmutableList.of(shuf, repeat);
    }

    @Nullable
    private static PendingIntent openAppIntent(Context ctx) {
        try {
            Intent intent = new Intent(ctx, MainActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_LAUNCHER)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
            return PendingIntent.getActivity(ctx, 0, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        } catch (Throwable t) {
            AppLog.w(TAG, "session activity intent unavailable", t);
            return null;
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Browse tree
    // ---------------------------------------------------------------------------------------------

    private MediaItem folder(String id, String title) {
        return new MediaItem.Builder()
            .setMediaId(id)
            .setMediaMetadata(
                new MediaMetadata.Builder().setTitle(title).setIsBrowsable(true).setIsPlayable(false).setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED).build())
            .build();
    }

    private ImmutableList<MediaItem> tabs() {
        return ImmutableList.of(
            folder(MediaIds.MIXES, getString(R.string.nocturne_auto_mixes)),
            folder(MediaIds.PLAYLISTS, getString(R.string.nocturne_auto_playlists)),
            folder(MediaIds.LIKED, getString(R.string.nocturne_auto_liked)),
            folder(MediaIds.RECENT, getString(R.string.nocturne_auto_recent)),
            folder(MediaIds.ALBUMS, getString(R.string.nocturne_auto_albums)),
            folder(MediaIds.ARTISTS, getString(R.string.nocturne_auto_artists)),
            folder(MediaIds.DOWNLOADS, getString(R.string.nocturne_auto_downloads)));
    }

    private MediaItem nodeItem(Library.Node n) {
        MediaMetadata.Builder md;
        MediaItem.Builder b = new MediaItem.Builder().setMediaId(n.id);
        if (n.track != null) {
            md = offlineArt(songMeta(n.track.title, n.track.artist, n.track.album, n.track.artUrl, n.track.durationMs), n.track.id);
            b.setUri(trackUri(n.track.id));
            if (n.track.liked) likedIds.add(n.track.id);
        } else {
            md = new MediaMetadata.Builder()
                .setTitle(n.title)
                .setSubtitle(n.subtitle)
                .setIsBrowsable(n.browsable)
                .setIsPlayable(n.playable)
                .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED);
            if (!n.artUrl.isEmpty()) md.setArtworkUri(Uri.parse(n.artUrl));
        }
        return b.setMediaMetadata(md.build()).build();
    }

    private ImmutableList<MediaItem> nodeItems(List<Library.Node> nodes) {
        ImmutableList.Builder<MediaItem> out = ImmutableList.builder();
        for (Library.Node n : nodes) out.add(nodeItem(n));
        return out.build();
    }

    private boolean signedIn() {
        return api != null && api.hasSession();
    }

    private static LibraryResult<ImmutableList<MediaItem>> authError() {
        return LibraryResult.ofError(SessionError.ERROR_SESSION_AUTHENTICATION_EXPIRED);
    }

    private static <T> LibraryResult<T> failure(Throwable t) {
        AppLog.w(TAG, "library request failed: " + t.getClass().getSimpleName());
        if (t instanceof NocturneApi.AuthException) return LibraryResult.ofError(SessionError.ERROR_SESSION_AUTHENTICATION_EXPIRED);
        return LibraryResult.ofError(SessionError.ERROR_UNKNOWN);
    }

    /** Turns a browse/voice request into a queue (the whole container the song belongs to). */
    private MediaSession.MediaItemsWithStartPosition resolve(List<MediaItem> req, int startIndex, long startPositionMs) throws IOException {
        Library lib = library;
        if (lib == null || !signedIn()) throw new NocturneApi.AuthException("signed out");
        List<MediaItem> out = new ArrayList<>();
        Map<String, String> json = new HashMap<>();
        String name = "";
        int start = 0;

        MediaItem first = req.isEmpty() ? null : req.get(0);
        MediaIds.Parsed p0 = first == null ? null : MediaIds.parse(first.mediaId);
        String query = first == null ? null : first.requestMetadata.searchQuery;
        boolean voice = first != null && query != null && (first.mediaId.isEmpty() || p0.kind.isEmpty());
        boolean emptyRequest = req.isEmpty();

        if (voice || emptyRequest) {
            String ctx = voice && !query.trim().isEmpty() ? lib.resolveVoiceQuery(query) : MediaIds.LIKED;
            Library.TrackList tl = lib.tracksOf(ctx);
            if (tl.tracks.isEmpty() && !ctx.equals(MediaIds.RECENT) && query != null && query.trim().isEmpty()) tl = lib.tracksOf(MediaIds.RECENT);
            if (tl.tracks.isEmpty()) throw new IOException("nothing to play");
            name = tl.name;
            for (TrackInfo t : tl.tracks) {
                MediaItem it = queueItem(t);
                out.add(it);
                json.put(it.mediaId, t.json);
            }
        } else if (req.size() == 1) {
            MediaItem it = req.get(0);
            MediaIds.Parsed p = MediaIds.parse(it.mediaId);
            if (MediaIds.KIND_TRACK.equals(p.kind)) {
                Library.TrackList tl = p.ctx.isEmpty() ? null : lib.tracksOf(p.ctx);
                int at = -1;
                if (tl != null) {
                    for (int i = 0; i < tl.tracks.size(); i++) {
                        if (tl.tracks.get(i).id.equals(p.id)) {
                            at = i;
                            break;
                        }
                    }
                }
                if (tl != null && at >= 0) {
                    name = tl.name;
                    start = at;
                    for (TrackInfo t : tl.tracks) {
                        MediaItem q = queueItem(t);
                        out.add(q);
                        json.put(q.mediaId, t.json);
                    }
                } else {
                    TrackInfo t = lib.track(p.id);
                    if (t == null) throw new IOException("unknown track");
                    MediaItem q = queueItem(t);
                    out.add(q);
                    json.put(q.mediaId, t.json);
                }
            } else if (isContainer(p.kind)) {
                Library.TrackList tl = lib.tracksOf(it.mediaId);
                if (tl.tracks.isEmpty()) throw new IOException("empty container");
                name = tl.name;
                for (TrackInfo t : tl.tracks) {
                    MediaItem q = queueItem(t);
                    out.add(q);
                    json.put(q.mediaId, t.json);
                }
            } else {
                out.add(it); // already a playable queue item
            }
        } else {
            for (MediaItem it : req) {
                MediaIds.Parsed p = MediaIds.parse(it.mediaId);
                if (MediaIds.KIND_TRACK.equals(p.kind)) {
                    TrackInfo t = lib.track(p.id);
                    if (t == null) continue;
                    MediaItem q = queueItem(t);
                    out.add(q);
                    json.put(q.mediaId, t.json);
                } else if (it.localConfiguration != null) {
                    out.add(it);
                }
            }
            start = Math.min(Math.max(0, startIndex), Math.max(0, out.size() - 1));
        }
        if (out.isEmpty()) throw new IOException("nothing to play");
        final String ctxName = name;
        final Map<String, SongFacts> heard = new HashMap<>();
        for (MediaItem it : out) {
            String track = json.get(it.mediaId);
            SongFacts f = null;
            try {
                f = track == null ? null : SongFacts.fromTrack(new JSONObject(track));
            } catch (JSONException ignored) {
                /* plays without it */
            }
            if (f != null) heard.put(trackIdOf(it), f);
        }
        main.post(() -> {
            trackJson.clear();
            trackJson.putAll(json);
            facts.putAll(heard);
            contextName = ctxName;
            context = null;
            order.clear();
            externalQueuePending = true;
        });
        return new MediaSession.MediaItemsWithStartPosition(out, start, C.TIME_UNSET);
    }

    private static boolean isContainer(String kind) {
        return MediaIds.KIND_MIX.equals(kind)
            || MediaIds.KIND_PLAYLIST.equals(kind)
            || MediaIds.KIND_ALBUM.equals(kind)
            || MediaIds.KIND_ARTIST.equals(kind)
            || MediaIds.LIKED.equals(kind)
            || MediaIds.RECENT.equals(kind);
    }

    private final class Callback implements MediaLibrarySession.Callback {
        @NonNull
        @Override
        public MediaSession.ConnectionResult onConnect(@NonNull MediaSession mediaSession, @NonNull MediaSession.ControllerInfo controller) {
            // Media3's defaults plus our three buttons, for every controller: OEM surfaces (Samsung quick
            // panel / Now Bar) and Android Auto must be able to use them.
            MediaSession.ConnectionResult defaults =
                new MediaSession.ConnectionResult.AcceptedResultBuilder(mediaSession, controller).build();
            SessionCommands commands = defaults.availableSessionCommands.buildUpon().add(LIKE).add(SHUFFLE).add(REPEAT).build();
            return new MediaSession.ConnectionResult.AcceptedResultBuilder(mediaSession, controller)
                .setAvailableSessionCommands(commands)
                // "Next" must be offered even at the end of the queue (autoplay / repeat decide what it does).
                .setAvailablePlayerCommands(defaults.availablePlayerCommands.buildUpon()
                    .add(Player.COMMAND_SEEK_TO_NEXT)
                    .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                    .build())
                .setMediaButtonPreferences(buttons())
                .build();
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetLibraryRoot(
            @NonNull MediaLibrarySession s, @NonNull MediaSession.ControllerInfo browser, @Nullable LibraryParams params) {
            MediaItem root = new MediaItem.Builder()
                .setMediaId(MediaIds.ROOT)
                .setMediaMetadata(new MediaMetadata.Builder().setTitle("Nocturne").setIsBrowsable(true).setIsPlayable(false).setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED).build())
                .build();
            return Futures.immediateFuture(LibraryResult.ofItem(root, params));
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetItem(
            @NonNull MediaLibrarySession s, @NonNull MediaSession.ControllerInfo browser, @NonNull String mediaId) {
            for (MediaItem t : tabs()) if (t.mediaId.equals(mediaId)) return Futures.immediateFuture(LibraryResult.ofItem(t, null));
            if (MediaIds.ROOT.equals(mediaId)) {
                return Futures.immediateFuture(LibraryResult.ofItem(folder(MediaIds.ROOT, "Nocturne"), null));
            }
            return io.submit(() -> {
                try {
                    MediaIds.Parsed p = MediaIds.parse(mediaId);
                    Library lib = library;
                    if (lib == null || !signedIn()) return LibraryResult.<MediaItem>ofError(SessionError.ERROR_SESSION_AUTHENTICATION_EXPIRED);
                    if (MediaIds.KIND_TRACK.equals(p.kind)) {
                        TrackInfo t = lib.track(p.id);
                        if (t == null) return LibraryResult.<MediaItem>ofError(SessionError.ERROR_BAD_VALUE);
                        return LibraryResult.ofItem(nodeItem(new Library.Node(mediaId, t.title, t.artist, t.artUrl, false, true, t)), null);
                    }
                    return LibraryResult.<MediaItem>ofError(SessionError.ERROR_NOT_SUPPORTED);
                } catch (Throwable t) {
                    return failure(t);
                }
            });
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> onGetChildren(
            @NonNull MediaLibrarySession s,
            @NonNull MediaSession.ControllerInfo browser,
            @NonNull String parentId,
            int page,
            int pageSize,
            @Nullable LibraryParams params) {
            if (!signedIn()) return Futures.immediateFuture(authError());
            if (MediaIds.ROOT.equals(parentId)) {
                int[] sl = MediaIds.slice(7, MediaIds.window(page, pageSize));
                return Futures.immediateFuture(LibraryResult.ofItemList(tabs().subList(sl[0], sl[1]), params));
            }
            return io.submit(() -> {
                try {
                    Library lib = library;
                    if (lib == null) return LibraryResult.<ImmutableList<MediaItem>>ofError(SessionError.ERROR_UNKNOWN);
                    return LibraryResult.ofItemList(nodeItems(lib.children(parentId, page, pageSize)), params);
                } catch (Throwable t) {
                    return failure(t);
                }
            });
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<Void>> onSearch(
            @NonNull MediaLibrarySession s, @NonNull MediaSession.ControllerInfo browser, @NonNull String query, @Nullable LibraryParams params) {
            if (!signedIn()) return Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_SESSION_AUTHENTICATION_EXPIRED));
            io.execute(() -> {
                try {
                    Library lib = library;
                    if (lib == null) return;
                    List<Library.Node> nodes = lib.search(query, 50);
                    searchResults.put(query, nodes);
                    s.notifySearchResultChanged(browser, query, nodes.size(), params);
                } catch (Throwable t) {
                    AppLog.w(TAG, "search failed: " + t.getClass().getSimpleName());
                }
            });
            return Futures.immediateFuture(LibraryResult.ofVoid());
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> onGetSearchResult(
            @NonNull MediaLibrarySession s,
            @NonNull MediaSession.ControllerInfo browser,
            @NonNull String query,
            int page,
            int pageSize,
            @Nullable LibraryParams params) {
            return io.submit(() -> {
                try {
                    List<Library.Node> nodes = searchResults.get(query);
                    if (nodes == null && library != null) nodes = library.search(query, 50);
                    if (nodes == null) nodes = new ArrayList<>();
                    int[] sl = MediaIds.slice(nodes.size(), MediaIds.window(page, pageSize));
                    return LibraryResult.ofItemList(nodeItems(nodes.subList(sl[0], sl[1])), params);
                } catch (Throwable t) {
                    return failure(t);
                }
            });
        }

        @NonNull
        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onSetMediaItems(
            @NonNull MediaSession mediaSession,
            @NonNull MediaSession.ControllerInfo controller,
            @NonNull List<MediaItem> mediaItems,
            int startIndex,
            long startPositionMs) {
            return io.submit(() -> resolve(mediaItems, startIndex, startPositionMs));
        }

        @NonNull
        @Override
        public ListenableFuture<List<MediaItem>> onAddMediaItems(
            @NonNull MediaSession mediaSession, @NonNull MediaSession.ControllerInfo controller, @NonNull List<MediaItem> mediaItems) {
            return io.submit(() -> resolve(mediaItems, 0, C.TIME_UNSET).mediaItems);
        }

        /** System "resume" (media resumption card, Bluetooth / Android Auto play after a reboot): the saved queue. */
        @NonNull
        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onPlaybackResumption(
            @NonNull MediaSession mediaSession, @NonNull MediaSession.ControllerInfo controller, boolean isForPlayback) {
            SessionStore.Restored r = SessionStore.parse(SessionStore.load(NocturneMediaService.this));
            if (r == null) return Futures.immediateFailedFuture(new UnsupportedOperationException("nothing to resume"));
            Map<String, String> json = new HashMap<>();
            List<MediaItem> items = itemsOf(r, json);
            main.post(() -> {
                trackJson.putAll(json);
                rememberFacts(r);
                restoreOrder(r);
            });
            return Futures.immediateFuture(new MediaSession.MediaItemsWithStartPosition(items, r.index, r.positionMs));
        }

        @NonNull
        @Override
        public ListenableFuture<SessionResult> onCustomCommand(
            @NonNull MediaSession mediaSession,
            @NonNull MediaSession.ControllerInfo controller,
            @NonNull SessionCommand customCommand,
            @NonNull Bundle args) {
            String action = customCommand.customAction;
            ExoPlayer p = player;
            if (p == null) return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_SUCCESS));
            if (ACTION_LIKE.equals(action)) {
                toggleLike();
            } else if (ACTION_SHUFFLE.equals(action)) {
                if (EventHub.hasSink()) emitCommand("shuffle");
                else shuffleHere(!shuffleOn); // no WebView to own the order
            } else if (ACTION_REPEAT.equals(action)) {
                if (EventHub.hasSink()) {
                    emitCommand("repeat");
                } else {
                    int m = p.getRepeatMode();
                    p.setRepeatMode(m == Player.REPEAT_MODE_OFF ? Player.REPEAT_MODE_ALL : m == Player.REPEAT_MODE_ALL ? Player.REPEAT_MODE_ONE : Player.REPEAT_MODE_OFF);
                    changedHere = true;
                }
            } else {
                return Futures.immediateFuture(new SessionResult(SessionError.ERROR_NOT_SUPPORTED));
            }
            return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_SUCCESS));
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Nocturne Connect while the app is not on screen
    // ---------------------------------------------------------------------------------------------

    private static final int UP_NEXT = 50;
    private static final int LOOKUP_BATCH = 500;
    /** Songs asked for one by one: the streamed ones, or all of them on a server without the lookup. */
    private static final int MAX_SINGLES = 50;
    /** Waits before asking again when the network fails: what was asked for must not get lost in a cut. */
    private static final long[] LOOKUP_RETRY_MS = {1000, 3000, 8000, 15_000};

    private void tellConnect() {
        ConnectLink c = connect;
        ExoPlayer p = player;
        if (c == null || p == null) return;
        boolean sounding = p.getPlayWhenReady() && p.getMediaItemCount() > 0 && p.getPlaybackState() != Player.STATE_ENDED;
        c.playing(sounding || (remotePlayer != null && remotePlayer.isRemote()));
        c.changed();
    }

    /** The screen has taken what changed here. */
    void screenUpToDate() {
        changedHere = false;
    }

    private PlayOrder orderNow(ExoPlayer p) {
        List<PlayOrder.Entry> entries = new ArrayList<>();
        for (int i = 0; i < p.getMediaItemCount(); i++) {
            String uid = p.getMediaItemAt(i).mediaId;
            PlayOrder.Entry e = order.get(uid);
            entries.add(e == null ? new PlayOrder.Entry(uid, false, false, -1) : e);
        }
        return new PlayOrder(entries, p.getCurrentMediaItemIndex());
    }

    @Nullable
    @Override
    public JSONObject connectState() {
        ExoPlayer p = player;
        ConnectLink c = connect;
        MediaItem cur = p == null ? null : p.getCurrentMediaItem();
        if (cur == null || c == null) return null;
        JSONArray queued = new JSONArray();
        JSONArray upNext = new JSONArray();
        PlayOrder now = orderNow(p);
        int queuedEnd = now.insertAt(false);
        for (int i = now.index + 1; i < now.entries.size() && upNext.length() < UP_NEXT; i++) {
            if (i < queuedEnd) {
                if (queued.length() < UP_NEXT) queued.put(trackIdOf(p.getMediaItemAt(i)));
            } else if (!now.entries.get(i).autoplay) {
                upNext.put(trackIdOf(p.getMediaItemAt(i)));
            }
        }
        try {
            JSONObject from = context != null ? context : contextName.isEmpty() ? null : new JSONObject().put("type", "tracks").put("name", contextName);
            String status = statusOf(p);
            return new JSONObject()
                .put("status", "ended".equals(status) ? "paused" : status)
                .put("track", wireTrack(cur))
                .put("position", Math.round(Math.max(0, p.getCurrentPosition()) / 1000.0))
                .put("duration", Math.round(durationMsOf(p) / 1000.0))
                .put("shuffle", shuffleOn)
                .put("repeat", repeatName(p.getRepeatMode()))
                .put("volume", c.volume())
                .put("muted", c.muted())
                .put("queueLength", p.getMediaItemCount())
                .put("context", from == null ? JSONObject.NULL : from)
                .put("upNext", upNext)
                .put("userQueue", queued);
        } catch (JSONException e) {
            return null;
        }
    }

    /** The song as the server describes it; what the queue knows of it until that comes. */
    private JSONObject wireTrack(MediaItem item) throws JSONException {
        String full = trackJson.get(item.mediaId);
        if (full != null) return new JSONObject(full);
        final String id = trackIdOf(item);
        final Library lib = library;
        if (lib != null && !id.equals(askedTrack)) {
            askedTrack = id;
            io.execute(() -> {
                try {
                    TrackInfo t = lib.track(id);
                    if (t != null) main.post(() -> {
                        trackJson.put(item.mediaId, t.json);
                        tellConnect();
                    });
                } catch (IOException | RuntimeException e) {
                    AppLog.w(TAG, "song data not available: " + e.getClass().getSimpleName());
                }
            });
        }
        MediaMetadata m = item.mediaMetadata;
        JSONArray artists = new JSONArray();
        if (m.artist != null) for (String name : m.artist.toString().split(", ")) artists.put(new JSONObject().put("id", "").put("name", name));
        JSONArray artwork = new JSONArray();
        if (m.artworkUri != null) artwork.put(new JSONObject().put("url", m.artworkUri.toString()));
        return new JSONObject()
            .put("id", id)
            .put("title", m.title == null ? "" : m.title.toString())
            .put("artists", artists)
            .put("album", m.albumTitle == null ? JSONObject.NULL : new JSONObject().put("id", "").put("title", m.albumTitle.toString()))
            .put("duration", m.durationMs == null ? 0 : m.durationMs / 1000.0)
            .put("artwork", artwork);
    }

    /** A command of another device, with nobody at the screen to obey it. */
    @Override
    public void connectCommand(String kind, JSONObject payload) {
        ExoPlayer p = player;
        if (p == null) return;
        switch (kind) {
            case "play":
                cmdPlay();
                break;
            case "pause":
                cmdPause();
                break;
            case "toggle":
                if (p.getPlayWhenReady() && p.getPlaybackState() != Player.STATE_ENDED) cmdPause();
                else cmdPlay();
                break;
            case "next":
                if (p.hasNextMediaItem()) {
                    p.seekToNextMediaItem();
                    cmdPlay();
                }
                break;
            case "previous":
                p.seekToPrevious();
                if (p.getCurrentPosition() == 0) cmdPlay();
                break;
            case "stop":
                cmdStop();
                break;
            case "seek":
                cmdSeek(payload.optDouble("position", 0));
                break;
            case "setShuffle":
                shuffleHere(payload.optBoolean("on", false));
                break;
            case "setRepeat":
                cmdSetRepeat(payload.optString("mode", "off"));
                changedHere = true;
                emitQueue();
                break;
            case "setVolume":
                if (connect != null) {
                    connect.remoteVolume(payload.optDouble("volume", connect.volume()), payload.optBoolean("muted", !payload.has("volume") && connect.muted()));
                    cmdSetVolume(connect.muted() ? 0 : connect.volume());
                }
                break;
            case "addToQueue":
            case "playNext":
                addHere(idsOf(payload), "playNext".equals(kind));
                break;
            case "playContext":
                playHere(idsOf(payload), payload);
                break;
            default:
        }
    }

    private static List<String> idsOf(JSONObject payload) {
        List<String> ids = new ArrayList<>();
        JSONArray arr = payload.optJSONArray("trackIds");
        for (int i = 0; arr != null && i < arr.length(); i++) {
            String id = arr.optString(i, "");
            if (!id.isEmpty()) ids.add(id);
        }
        return ids;
    }

    /** Current data of songs, by id; the ones that no longer exist are missing. Uses the network. */
    private Map<String, TrackInfo> lookUp(List<String> ids) throws IOException {
        Library lib = library;
        if (lib == null) throw new IOException("not ready");
        Map<String, TrackInfo> found = new HashMap<>();
        for (int i = 0; i < ids.size(); i += LOOKUP_BATCH) {
            try {
                for (TrackInfo t : lib.lookUp(ids.subList(i, Math.min(ids.size(), i + LOOKUP_BATCH)))) found.put(t.id, t);
            } catch (NocturneApi.HttpException e) {
                if (e.status != 404 && e.status != 405) throw e;
                break; // an older server
            }
        }
        int singles = 0;
        for (String id : ids) {
            if (found.containsKey(id)) continue;
            if (++singles > MAX_SINGLES) break;
            try {
                TrackInfo t = lib.track(id);
                if (t != null) found.put(id, t);
            } catch (NocturneApi.HttpException e) {
                AppLog.w(TAG, "song not found");
            }
        }
        return found;
    }

    private Map<String, TrackInfo> lookUpPatiently(List<String> ids) throws IOException {
        for (int i = 0; ; i++) {
            try {
                return lookUp(ids);
            } catch (NocturneApi.HttpException | NocturneApi.AuthException e) {
                throw e;
            } catch (IOException e) {
                if (i >= LOOKUP_RETRY_MS.length) throw e;
                try {
                    Thread.sleep(LOOKUP_RETRY_MS[i]);
                } catch (InterruptedException stop) {
                    throw e;
                }
            }
        }
    }

    /** Looks the songs up and hands them, in order, to the main thread. */
    private void withTracks(List<String> ids, java.util.function.Consumer<List<TrackInfo>> then) {
        if (ids.isEmpty()) return;
        lookups.execute(() -> {
            try {
                Map<String, TrackInfo> found = lookUpPatiently(ids);
                List<TrackInfo> tracks = new ArrayList<>();
                for (String id : ids) tracks.add(found.get(id));
                main.post(() -> {
                    if (player != null) then.accept(tracks);
                });
            } catch (IOException | RuntimeException e) {
                AppLog.w(TAG, "songs from another device not loaded: " + e.getClass().getSimpleName());
            }
        });
    }

    private MediaItem remember(TrackInfo t, boolean queued) {
        MediaItem item = queueItem(t);
        trackJson.put(item.mediaId, t.json);
        order.put(item.mediaId, new PlayOrder.Entry(item.mediaId, queued, false, -1));
        try {
            SongFacts f = SongFacts.fromTrack(new JSONObject(t.json));
            if (f != null) facts.put(t.id, f);
        } catch (JSONException ignored) {
            /* plays without it */
        }
        return item;
    }

    private void addHere(List<String> ids, boolean next) {
        withTracks(ids, tracks -> {
            ExoPlayer p = player;
            boolean empty = p.getMediaItemCount() == 0;
            List<MediaItem> items = new ArrayList<>();
            for (TrackInfo t : tracks) if (t != null) items.add(remember(t, !empty));
            if (items.isEmpty()) return;
            p.addMediaItems(empty ? 0 : orderNow(p).insertAt(next), items);
            queueChangedHere();
            if (empty) cmdPlay();
        });
    }

    private void playHere(List<String> ids, JSONObject payload) {
        final int seq = ++playSeq;
        withTracks(ids, tracks -> {
            if (seq != playSeq) return; // something else was asked for meanwhile
            ExoPlayer p = player;
            int wanted = payload.optInt("startIndex", 0);
            int start = 0;
            List<TrackInfo> found = new ArrayList<>();
            for (int i = 0; i < tracks.size(); i++) {
                if (i == wanted) start = found.size();
                if (tracks.get(i) != null) found.add(tracks.get(i));
            }
            if (found.isEmpty()) return;
            start = Math.min(start, found.size() - 1);
            finishListen();
            trackJson.clear();
            order.clear();
            context = payload.optJSONObject("context");
            contextName = "";
            shuffleOn = payload.optBoolean("shuffle", shuffleOn);
            List<MediaItem> items = new ArrayList<>();
            for (TrackInfo t : found) items.add(remember(t, false));
            p.setShuffleModeEnabled(false);
            p.setMediaItems(items, start, 0);
            if (shuffleOn) applyOrder(p, orderNow(p).shuffled(true, new java.util.Random()));
            queueChangedHere();
            cmdPlay();
        });
    }

    private void shuffleHere(boolean on) {
        ExoPlayer p = player;
        if (p == null || on == shuffleOn) return;
        shuffleOn = on;
        if (p.getMediaItemCount() > 0) applyOrder(p, orderNow(p).shuffled(on, new java.util.Random()));
        queueChangedHere();
    }

    /** Puts the queue in another order without interrupting the song. */
    private void applyOrder(ExoPlayer p, PlayOrder wanted) {
        Map<String, MediaItem> byUid = new HashMap<>();
        for (int i = 0; i < p.getMediaItemCount(); i++) byUid.put(p.getMediaItemAt(i).mediaId, p.getMediaItemAt(i));
        List<MediaItem> items = new ArrayList<>();
        for (PlayOrder.Entry e : wanted.entries) {
            items.add(byUid.get(e.uid));
            order.put(e.uid, e);
        }
        alignAround(p, items, wanted.index);
    }

    private void queueChangedHere() {
        changedHere = true;
        refreshButtons();
        persistSession();
        emitQueue();
        tellConnect();
    }

    private void emitCommand(String kind) {
        try {
            EventHub.emit(new JSONObject().put("type", "command").put("kind", kind));
        } catch (JSONException ignored) {
            /* never */
        }
    }

    /** Heart button: optimistic flip, then the server call; the WebView (if alive) mirrors it. */
    private void toggleLike() {
        final String id = currentTrackId();
        final NocturneApi a = api;
        if (id == null || id.isEmpty() || a == null) return;
        final boolean now = !likedIds.contains(id);
        cmdSetLiked(id, now);
        try {
            EventHub.emit(new JSONObject().put("type", "liked").put("trackId", id).put("liked", now));
        } catch (JSONException ignored) {
            /* never */
        }
        io.execute(() -> {
            try {
                a.request(now ? "PUT" : "DELETE", "/v1/library/tracks/" + NocturneApi.pathId(id), null);
            } catch (Throwable t) {
                AppLog.w(TAG, "like failed: " + t.getClass().getSimpleName());
                main.post(() -> {
                    cmdSetLiked(id, !now);
                    try {
                        EventHub.emit(new JSONObject().put("type", "liked").put("trackId", id).put("liked", !now));
                    } catch (JSONException ignored) {
                        /* never */
                    }
                });
            }
        });
    }
}
