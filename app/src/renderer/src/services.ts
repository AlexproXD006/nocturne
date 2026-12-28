/** App-wide singletons wired together. */
import { platform } from './platform'
import { createSessionStore } from './store/session'
import { createPlayerStore } from './store/player'
import { createConnectStore } from './store/connect'
import { createTogetherStore } from './store/together'
import { bindRemoteControl } from './platform/remoteControl'
import { onIos } from './lib/ios'
import { AudioEngine } from './player/engine'
import { NativeEngine } from './player/nativeEngine'
import { useLikes } from './store/likes'
import type { StoredSession } from './api/client'
import { LrclibClient } from './lyrics/lrclib'
import { useSettings } from './store/settings'
import { createEqStore } from './store/eq'
import { createPushStore } from './store/push'
import { useUi } from './store/ui'
import { chatOnScreen, openChat } from './store/chat'
import { defaultDeviceName } from './lib/deviceName'
import { resolveTracks } from './player/resolveTracks'
import { createPlayback } from './player/playback'
import { createPlayQueue } from './lib/playQueue'
import { createSleepTimer } from './store/sleepTimer'
import { createListenBrainzStore } from './store/listenbrainz'
import { currentItem } from './player/queue'
import { appThemePayload, sameAppTheme, type AppThemePayload } from './lib/widgetTheme'
import { loadSavedSession, storeSavedSession } from './lib/playerSession'
import { createQueueRefresher } from './lib/queueRefresh'
import { createConnectivityStore } from './store/connectivity'
import { createOfflineStore } from './store/offline'
import { createLikeQueue } from './lib/offline/pendingLikes'
import { classify } from './lib/offline/connectivity'
import { ApiError } from './api/errors'
import { t as tr } from './i18n'
import { isStreamed } from './lib/streamed'
import { resources } from './lib/resource'
import { createLastValueSaver } from './lib/lastValue'
import type { Track, ServerLyrics, PlaylistDetail, AlbumDetail } from './api/types'
import type { CollectionKind } from './lib/offline/sync'

export { platform }

/** A human label for this device, used as the Connect session name. */
export function autoDeviceName(): string {
  return defaultDeviceName(platform.kind, typeof navigator !== 'undefined' ? navigator.userAgent : '')
}

function deviceName(): string {
  return useSettings.getState().deviceName || autoDeviceName()
}

/** Online / offline: navigator.onLine, native connectivity (Android) and whether the server answers. */
export const useConnectivity = createConnectivityStore({
  browserOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
  ping: () => api.ping()
})

export const { useSession, api } = createSessionStore({
  // Android: the native side refreshes the session.
  nativeAuth: platform.nativePlayer?.auth,
  onResult: (err) => useConnectivity.getState().report(err),
  secure: platform.secure,
  cookieSession: Boolean(platform.hostedOrigin),
  hostedOrigin: platform.hostedOrigin,
  defaultServer: import.meta.env.VITE_DEFAULT_SERVER ?? '',
  beforeLogout: () => usePush.getState().leave()
})

// First subscriber on purpose: the ones below read `online`.
useSession.subscribe((s, prev) => {
  if (s.ended === prev.ended) return
  useConnectivity.getState().setSessionUsable(s.ended === null)
  // Signing in again was an answer from the server.
  if (s.ended === null && s.status === 'signedIn') useConnectivity.getState().report(null)
})

/** Another account signed in over the previous one, without signing out. */
function switchedAccount(s: { session: StoredSession | null }, prev: { session: StoredSession | null }): boolean {
  return Boolean(s.session && prev.session && s.session.user.id !== prev.session.user.id)
}

export const lrclib = new LrclibClient()

let engineRef: AudioEngine | null = null
export function getEngine(): AudioEngine | null {
  return engineRef
}

/** Android: the engine facade whose `currentTime` is interpolated between the service's position reports. */
export function getNativeClock(): { currentTime: number } | null {
  return nativeEngine
}

/** Durable queue of play reports: a play is not lost when the app is killed or offline. */
export const playQueue = createPlayQueue({
  owner: () => useSession.getState().session?.user.id ?? '',
  send: (p) => api.reportPlayed(p.trackId, p.seconds, { playId: p.playId, at: p.at })
})

/** True when the network type is known to be metered (Network Information API; native on Android). */
function unmetered(): boolean | null {
  const native = useConnectivity.getState().unmetered
  if (native !== null) return native
  const c = (typeof navigator !== 'undefined' ? (navigator as { connection?: { type?: string; saveData?: boolean } }).connection : undefined) ?? null
  if (!c) return null
  if (c.type) return c.type !== 'cellular'
  return c.saveData ? false : null
}

/**
 * Offline playback and downloads: the automatic cache of recent tracks, pinned downloads, their queue
 * and metadata (see store/offline.ts and docs/OFFLINE.md).
 */
export const useOffline = createOfflineStore({
  backend: platform.offline?.backend ?? null,
  native: platform.offline?.native ?? null,
  meta: platform.offline?.meta ?? null,
  api: {
    stream: (id, signal) => api.stream(id, signal),
    offlineManifest: (id, signal) => api.offlineManifest(id, signal),
    playlist: (id, signal) => api.playlist(id, signal),
    album: (id, signal) => api.album(id, signal),
    mix: (id, signal) => api.mix(id, signal)
  },
  online: () => useConnectivity.getState().online,
  unmetered,
  notify: (message, tone) => useUi.getState().toast(message, tone)
})

/** Like / unlike that survives being offline: queued and sent later. */
export const likeQueue = createLikeQueue({
  owner: () => useSession.getState().session?.user.id ?? '',
  // With the session ended a like waits in the queue, as it does without network.
  send: async (id, liked) => {
    if (useSession.getState().ended) throw new ApiError('network', tr('session.ended'))
    await api.setLiked(id, liked)
  }
})
export const sendLike = (trackId: string, liked: boolean): Promise<void> => likeQueue.set(trackId, liked)

/** The server cannot be used right now: fall back to what is stored. */
function unavailable(err: unknown): boolean {
  return classify(err) === 'unreached' || !useConnectivity.getState().online
}

/** Lyrics from the server, or the stored copy when there is no network. */
export async function lyricsWithOffline(trackId: string, signal?: AbortSignal): Promise<ServerLyrics> {
  try {
    const l = await api.lyrics(trackId, signal)
    if (useOffline.getState().isAvailable(trackId)) void platform.offline?.meta?.putLyrics(trackId, l).catch(() => undefined)
    return l
  } catch (err) {
    if (unavailable(err)) {
      const cached = await useOffline.getState().lyricsFor(trackId)
      if (cached) return cached
    }
    throw err
  }
}

/**
 * Playlist / album / mix details: from the server, or - when the collection is downloaded and there is no
 * network - rebuilt from the stored track metadata.
 */
export async function collectionWithOffline<T extends PlaylistDetail | AlbumDetail>(kind: CollectionKind, id: string, fetcher: () => Promise<T>): Promise<T> {
  try {
    return await fetcher()
  } catch (err) {
    const col = useOffline.getState().collections[`${kind}:${id}`]
    if (!col || !unavailable(err)) throw err
    const tracks = useOffline.getState().tracks
    const list = col.trackIds.map((tid) => tracks[tid]).filter((x): x is Track => Boolean(x))
    const art = list[0]?.artwork ?? []
    const base = { id, artwork: art, tracks: list }
    return (kind === 'album' ? { ...base, title: col.name, artists: list[0]?.artists ?? [] } : { ...base, name: col.name }) as unknown as T
  }
}

function scrobbleOff(): boolean {
  return useSession.getState().server?.capabilities?.scrobble === false
}

/**
 * Equalizer: per-user state kept on the server and cached locally. It is applied to the Web Audio graph
 * (web, desktop, iOS) or sent to the Android Media3 service, which also persists it for when the app is closed.
 */
export const useEq = createEqStore({
  api,
  apply: (state) => {
    if (platform.nativePlayer) platform.nativePlayer.setEq({ enabled: state.enabled, preamp: state.preamp, gains: state.gains })
    else engineRef?.setEq(state)
  }
})
useSession.subscribe((s, prev) => {
  if (switchedAccount(s, prev) || (s.status === 'signedOut' && prev.status === 'signedIn')) useEq.getState().reset()
  if (s.status === 'signedIn' && (prev.status !== 'signedIn' || switchedAccount(s, prev))) void useEq.getState().load()
})
if (platform.nativePlayer) {
  const st = useEq.getState().snapshot()
  platform.nativePlayer.setEq({ enabled: st.enabled, preamp: st.preamp, gains: st.gains })
}

/** Messages of friends with the app closed: on for whoever is signed in, and off before anybody else can be. */
export const usePush = createPushStore({ api, push: platform.push ?? null, reason: platform.pushReason ?? 'here' })
{
  const on = (s: ReturnType<typeof useSession.getState>): boolean =>
    s.status === 'signedIn' && s.ended === null && s.server?.capabilities?.chat === true && s.server.capabilities.push === true
  /** A notification touched before it is known who is signed in. */
  let touched: string | null = null
  const open = (from: string): void => {
    const s = useSession.getState()
    if (s.status === 'restoring') touched = from
    else if (s.status === 'signedIn' && s.server?.capabilities?.chat === true) openChat(from)
  }
  useSession.subscribe((s, prev) => {
    if (switchedAccount(s, prev) || (s.status === 'signedOut' && prev.status !== 'signedOut')) void usePush.getState().leave()
    if (on(s) && (!on(prev) || switchedAccount(s, prev))) void usePush.getState().start(s.session!.user.id)
    if (touched !== null && s.status !== 'restoring') {
      const from = touched
      touched = null
      open(from)
    }
  })
  platform.push?.onTapped(open)
  platform.onMessageTapped?.(open)
  // Android asks the first time the app opens, and the answer may come after it was looked at.
  const again = (): void => {
    if (document.visibilityState === 'visible' && usePush.getState().status === 'denied') void usePush.getState().refresh()
  }
  if (platform.push && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', again)
    window.addEventListener('focus', again)
  }
}

/** Says that a friend has written: with the system's notification when the app is open behind other windows (Windows). */
async function tellMessage(from: string, name: string): Promise<void> {
  if (platform.notifyMessage && !document.hasFocus()) {
    const last = await api.chatMessages(from, { limit: 1 }).then(
      (page) => page.items.at(-1),
      () => undefined
    )
    const body = last && !last.mine ? last.text || (last.track ? tr('push.song', { title: last.track.title }) : '') : ''
    if (await platform.notifyMessage({ title: name || 'Nocturne', body: body || tr('push.wrote'), from })) return
  }
  useUi.getState().toast(tr('chat.new', { name }), 'info', { action: { label: tr('together.see'), run: () => openChat(from) } })
}

/** Android: the Media3 service plays (and reports plays); null elsewhere, where <audio> does. */
const nativePlayer = platform.nativePlayer ?? null
let nativeEngine: NativeEngine | null = null

/** Dragging the volume sends dozens of values a second; the settings only need the last one. */
const volumeSaver = createLastValueSaver<{ volume: number; muted: boolean }>((v) => useSettings.getState().update(v))
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('pagehide', volumeSaver.flush)

const inGroup = (): boolean => useTogether.getState().room !== null
const isGuest = (): boolean => useTogether.getState().room?.me === 'guest'

export const usePlayer = createPlayerStore({
  native: nativePlayer ?? undefined,
  onNativeTime: (position, duration) => nativeEngine?.mirror(position, duration),
  onNativePlaying: (playing) => nativeEngine?.setPlaying(playing),
  createEngine: (events) => {
    if (nativePlayer) return (nativeEngine = new NativeEngine(nativePlayer))
    engineRef = new AudioEngine(events, { direct: onIos() })
    engineRef.setEq(useEq.getState().snapshot())
    return engineRef
  },
  resolveStream: (trackId, force) => useOffline.getState().playbackFor(trackId, () => api.stream(trackId), force === true),
  isPlayable: (trackId) => useConnectivity.getState().online || useOffline.getState().isAvailable(trackId),
  onTrackStarted: (track) => useOffline.getState().onPlay(track),
  onNothingPlayable: () => useUi.getState().toast(tr('offline.nothingToPlay'), 'error'),
  isConnectionError: (err) => classify(err) === 'unreached',
  online: () => useConnectivity.getState().online,
  onInterrupted: () => useUi.getState().toast(tr('player.interrupted'), 'info'),
  reportPlayed: (trackId, seconds, meta) => {
    if (scrobbleOff() || isStreamed({ id: trackId })) return // streamed YouTube items: no history / stats
    if (!meta) {
      void api.reportPlayed(trackId, seconds).catch(() => undefined)
      return
    }
    playQueue.complete({ trackId, seconds: Math.round(seconds), ...meta })
    void playQueue.flush().catch(() => undefined)
  },
  persistListen: (listen) => {
    if (!scrobbleOff() && !isStreamed({ id: listen.trackId })) playQueue.save(listen)
  },
  dropListen: (playId) => playQueue.drop(playId),
  // In a group everybody changes song at the same moment.
  getCrossfade: () => (engineRef?.canCrossfade === false || inGroup() ? 0 : useSettings.getState().crossfade),
  getLevelling: () => useSettings.getState().levelling,
  getAutomix: () => engineRef?.canCrossfade === true && useSettings.getState().automix && !inGroup(),
  prefetchNative: (trackId) => void platform.offline?.native?.prefetch?.(trackId),
  getAutoplay: () => useSettings.getState().autoplay && !isGuest(),
  fetchAutoplay: async (seedId, exclude) => (useSession.getState().server?.capabilities?.radio === false ? [] : api.radio(seedId, exclude, 20)),
  loadSession: loadSavedSession,
  // What a group plays is not this person's queue: theirs is still the one saved.
  saveSession: (saved) => {
    if (!isGuest()) storeSavedSession(saved)
  },
  initialVolume: useSettings.getState().volume,
  initialMuted: useSettings.getState().muted,
  onNativeSynced: () => void useConnect.getState().resume(),
  onVolumeChange: (volume, muted) => volumeSaver.push({ volume, muted }),
  onError: (message) => useUi.getState().toast(message, 'error')
})

platform.nativePlayer?.setSound(useSettings.getState())
useSettings.subscribe((s, prev) => {
  if (s.levelling === prev.levelling && s.automix === prev.automix) return
  platform.nativePlayer?.setSound({ levelling: s.levelling, automix: s.automix && !inGroup() })
  usePlayer.getState().relevel()
})

/** Sleep timer (fullscreen player menu): fades out and pauses; see store/sleepTimer.ts. */
export const useSleepTimer = createSleepTimer({
  player: usePlayer,
  setOutputVolume: (v) => (nativePlayer ? nativePlayer.setVolume(v) : engineRef?.setVolume(v))
})
// A WebView may throttle timers in the background: re-check the wall-clock deadline when we come back.
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => useSleepTimer.getState().tick())
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('focus', () => useSleepTimer.getState().tick())
  window.addEventListener('pageshow', () => useSleepTimer.getState().tick())
}

export const useListenBrainz = createListenBrainzStore(api)

// Optional ListenBrainz "now playing": the server only sends it when the user turned it on.
let nowPlayingUid = ''
usePlayer.subscribe((s) => {
  const it = currentItem(s.queue)
  const uid = s.status === 'playing' && it ? it.uid : ''
  if (uid === nowPlayingUid) return
  nowPlayingUid = uid
  const st = useListenBrainz.getState().status
  if (uid && it && st?.connected && st.enabled && st.nowPlaying) void api.listenBrainzNowPlaying(it.track.id).catch(() => undefined)
})
useSession.subscribe((s, prev) => {
  const on = (x: typeof s): boolean => x.status === 'signedIn' && x.server?.capabilities?.listenbrainz === true
  if (switchedAccount(s, prev) || (s.status !== 'signedIn' && prev.status === 'signedIn')) useListenBrainz.getState().reset()
  if (on(s) && (!on(prev) || switchedAccount(s, prev))) void useListenBrainz.getState().load()
})

export const useConnect = createConnectStore({
  api,
  player: usePlayer,
  deviceName: deviceName(),
  platform: platform.kind,
  resolveTracks: (ids, context, known) => resolveTracks(ids, api, { context, known, catalog: useSession.getState().server?.capabilities?.catalog === true, lookup: useSession.getState().server?.capabilities?.trackLookup === true }),
  notify: (message, tone) => useUi.getState().toast(message, tone),
  onSocial: ({ what, from, name }) => {
    resources.invalidate('friends:')
    if (what === 'together') useUi.getState().toast(tr('together.invited'), 'info', { action: { label: tr('together.see'), run: () => useTogether.getState().show() } })
    if (what === 'message' && from && !chatOnScreen(from)) void tellMessage(from, name ?? '')
  },
  native: nativePlayer?.connect && {
    ...nativePlayer.connect,
    onEvent: (listener) => void nativePlayer.on((e) => {
      if (e.type === 'connect') listener(e.event)
    })
  }
})

/** Listening together: this device leads a group or follows one. */
export const useTogether = createTogetherStore({
  api,
  player: usePlayer,
  connect: useConnect,
  position: () => engineRef?.currentTime ?? nativeEngine?.currentTime ?? usePlayer.getState().position,
  canRate: () => engineRef?.canSetRate === true,
  setRate: (rate) => engineRef?.setRate(rate),
  notify: (message, tone, opts) => useUi.getState().toast(message, tone, opts)
})
useTogether.subscribe((s, prev) => {
  if ((s.room === null) === (prev.room === null)) return
  resources.invalidate('friends:together')
  const { levelling, automix } = useSettings.getState()
  platform.nativePlayer?.setSound({ levelling, automix: automix && s.room === null })
})
// Before the player forgets its queue, below.
useSession.subscribe((s, prev) => {
  if (s.status !== prev.status || s.ended !== prev.ended || switchedAccount(s, prev)) {
    if (s.status !== 'signedIn' || s.ended || switchedAccount(s, prev)) useTogether.getState().drop()
  }
})

/** Routes play / transport actions to the local player or the controlled Connect device. */
export const playback = createPlayback({
  player: usePlayer,
  connect: useConnect,
  led: () => {
    const { room, leave } = useTogether.getState()
    if (room?.me !== 'guest') return false
    useUi.getState().toast(tr('together.hostPicks', { name: room.host.name }), 'info', { action: { label: tr('together.leave'), run: leave } })
    return true
  }
})

// Renaming this device in the devices panel updates the live session too.
useSettings.subscribe((s, prev) => {
  if (s.deviceName !== prev.deviceName) void useConnect.getState().rename(s.deviceName || autoDeviceName())
})

// Signing out, or in with another account, stops playback and forgets the queue.
useSession.subscribe((s, prev) => {
  if ((prev.status === 'signedIn' && s.status === 'signedOut') || switchedAccount(s, prev)) usePlayer.getState().stop()
})

// Start/stop Connect with the session, but only when the server supports it.
function syncConnect(usable: boolean, connectCapable: boolean): void {
  if (usable && connectCapable) void useConnect.getState().start()
  else void useConnect.getState().stop()
}
useSession.subscribe((s, prev) => {
  const capable = s.server?.capabilities?.connect === true
  const prevCapable = prev.server?.capabilities?.connect === true
  if (s.status !== prev.status || s.ended !== prev.ended || capable !== prevCapable) syncConnect(s.status === 'signedIn' && !s.ended, capable)
})

// Send plays left over from a previous run (app killed, offline) once signed in, and whenever we are back online.
function flushPlays(): void {
  if (!scrobbleOff()) void playQueue.flush().catch(() => undefined)
}
useSession.subscribe((s, prev) => {
  if (s.status === 'signedIn' && prev.status !== 'signedIn') flushPlays()
})
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', flushPlays)
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') flushPlays()
  })
}

// ---- Offline wiring ------------------------------------------------------------------------------

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => {
    useConnectivity.getState().setBrowser(true)
    void useConnectivity.getState().probe()
  })
  window.addEventListener('offline', () => useConnectivity.getState().setBrowser(false))
}
const nativeOffline = platform.offline?.native ?? null
if (nativeOffline) {
  const apply = (online: boolean, unmeteredNow: boolean): void => useConnectivity.getState().setNative(online, unmeteredNow)
  void nativeOffline.network().then((n) => apply(n.online, n.unmetered))
  nativeOffline.on((e) => {
    if (e.type === 'network') apply(e.online, e.unmetered)
  })
}
/** A queue kept for days holds cover links that no longer work: ask for new ones. */
const queueRefresher = createQueueRefresher({
  tracks: () => usePlayer.getState().queue.items.map((it) => it.track),
  lookup: async (ids) => (await api.lookupTracks(ids)).items,
  apply: (fresh) => usePlayer.getState().refreshTracks(fresh)
})
const refreshQueue = (): void => {
  const s = useSession.getState()
  if (s.status !== 'signedIn' || !useConnectivity.getState().online || s.server?.capabilities?.trackLookup !== true) return
  void queueRefresher.run()
}
useSession.subscribe((s, prev) => {
  if (s.status !== prev.status || s.server !== prev.server) refreshQueue()
})
useConnectivity.subscribe((s, prev) => {
  if (s.online && !prev.online) refreshQueue()
})
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshQueue()
  })
}
refreshQueue()

// Storage + downloaded collections are ready once signed in; sync them (and send queued likes) whenever we are online.
const syncOffline = (): void => {
  if (useSession.getState().status !== 'signedIn' || !useConnectivity.getState().online) return
  void useOffline.getState().syncCollections().catch(() => undefined)
  void likeQueue.flush().catch(() => undefined)
}
useSession.subscribe((s, prev) => {
  if (s.status === 'signedIn' && prev.status !== 'signedIn') {
    void useOffline.getState().init().then(syncOffline)
  }
})
if (useSession.getState().status === 'signedIn') void useOffline.getState().init().then(syncOffline)
useConnectivity.subscribe((s, prev) => {
  if (s.online && !prev.online) {
    syncOffline()
    flushPlays()
    void useSession.getState().revalidate()
    if (!useConnect.getState().controlling) usePlayer.getState().resumeInterrupted()
  }
})
// Downloads' Wi-Fi gate follows the network type.
useConnectivity.subscribe((s, prev) => {
  if (s.unmetered !== prev.unmetered) useOffline.getState().update({})
})

// ---- Android native player (Media3 service, also the Android Auto backend) --------------------------

if (nativePlayer) {
  nativePlayer.on((e) => {
    if (e.type === 'liked') {
      useLikes.setState((st) => ({ overrides: { ...st.overrides, [e.trackId]: e.liked } }))
    }
  })

  // Theme + accent for the home-screen widgets' "Like the app" colours (stored natively, works with the app closed).
  let sentTheme: AppThemePayload | null = null
  const pushTheme = (): void => {
    const { theme, accent } = useSettings.getState()
    const next = appThemePayload(theme, accent)
    if (sameAppTheme(sentTheme, next)) return
    sentTheme = next
    nativePlayer.setAppTheme(next)
  }
  pushTheme()
  useSettings.subscribe((s, prev) => {
    if (s.theme !== prev.theme || s.accent !== prev.accent) pushTheme()
  })

  // Controlling another Connect device: hardware volume keys + notification mirror it (see remoteControl.ts).
  bindRemoteControl(nativePlayer, useConnect, playback)

  // The car's lyric line was retired (it did not work in Android Auto): clear it if an older version left it on.
  if (useSettings.getState().lyricsInCar) {
    nativePlayer.setLyricsInCar(false)
    useSettings.getState().update({ lyricsInCar: false })
  }
}
