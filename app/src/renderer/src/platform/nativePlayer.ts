import type { PluginListenerHandle } from '@capacitor/core'
import type {
  NativeNow,
  NativePlayer,
  NativeEq,
  NativeRemoteControl,
  RemoteTransportAction,
  NativePlayerEvent,
  NativeQueueItem,
  NativeRepeat,
  NativeAuth,
  NativeConnect,
  NativeContext,
  NativeSnapshot,
  NativeTokens,
  SetQueueOptions
} from './nativePlayerTypes'
import { ApiError } from '../api/errors'
import { t } from '../i18n'

type NativeAuthEvent = Parameters<Parameters<NativeAuth['on']>[0]>[0]

/**
 * JS side of the app-local Capacitor plugin `NocturneMedia`
 * (android/app/src/main/java/es/alexcloudweb/nocturne/media/NocturneMediaPlugin.java).
 */
export interface NocturneNativePlugin {
  setQueue(args: { items: NativeQueueItem[]; index: number; play?: boolean; startAt: number; reset: boolean; context: NativeContext | null }): Promise<void>
  play(): Promise<void>
  pause(): Promise<void>
  seek(args: { position: number }): Promise<void>
  setVolume(args: { volume: number }): Promise<void>
  setKaraoke(args: { on: boolean }): Promise<void>
  setRepeat(args: { mode: NativeRepeat }): Promise<void>
  setShuffle(args: { on: boolean }): Promise<void>
  setPauseAtEnd(args: { on: boolean }): Promise<void>
  stop(): Promise<void>
  setLiked(args: { trackId: string; liked: boolean }): Promise<void>
  setAuth(args: { session: NativeTokens | null }): Promise<void>
  getAuth(): Promise<{ session?: unknown }>
  refreshAuth(): Promise<{ session?: unknown; ended?: unknown }>
  setLyricsInCar(args: { enabled: boolean }): Promise<void>
  setEq(args: NativeEq): Promise<void>
  setSound(args: { levelling: boolean; automix: boolean }): Promise<void>
  setAppTheme(args: { theme: string; accent: string }): Promise<void>
  setRemoteControl(args: NativeRemoteControl): Promise<void>
  connectSession(): Promise<{ id?: unknown; volume?: unknown; muted?: unknown }>
  connectAttach(args: { id: string; name: string; platform: string }): Promise<void>
  connectDetach(): Promise<void>
  connectVolume(args: { volume: number; muted: boolean }): Promise<void>
  getSnapshot(): Promise<{ snapshot: NativeSnapshot | null }>
  resync(): Promise<{ listening?: unknown; now?: unknown }>
  addListener(event: 'event', listener: (e: unknown) => void): Promise<PluginListenerHandle>
}

const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

const TRANSPORT = new Set<RemoteTransportAction>(['play', 'pause', 'next', 'previous', 'seek'])
const STATES = new Set(['idle', 'buffering', 'playing', 'paused', 'ended'])

function parseTokens(raw: unknown): NativeTokens | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.accessToken !== 'string' || typeof r.refreshToken !== 'string' || typeof r.serverUrl !== 'string') return null
  return {
    serverUrl: r.serverUrl,
    accessToken: r.accessToken,
    refreshToken: r.refreshToken,
    expiresAt: num(r.expiresAt),
    userId: str(r.userId),
    ...(typeof r.profile === 'string' ? { profile: r.profile } : {})
  }
}

function parseAuthEvent(raw: unknown): NativeAuthEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.type === 'auth') {
    const tokens = parseTokens(r.session)
    return tokens ? { type: 'tokens', tokens } : null
  }
  return r.type === 'authEnded' ? { type: 'ended', reason: str(r.reason) } : null
}

function parseContext(raw: unknown): NativeContext | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.type !== 'string' || !r.type) return null
  return { type: r.type, ...(typeof r.id === 'string' && { id: r.id }), ...(typeof r.name === 'string' && { name: r.name }) }
}

export function parseSnapshot(raw: unknown): NativeSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.items) || r.items.length === 0) return null
  const items = r.items
    .filter((i): i is Record<string, unknown> => Boolean(i) && typeof i === 'object' && typeof (i as { uid?: unknown }).uid === 'string' && typeof (i as { trackId?: unknown }).trackId === 'string')
    .map((i) => ({
      uid: str(i.uid),
      trackId: str(i.trackId),
      title: str(i.title),
      artist: str(i.artist),
      album: str(i.album),
      artworkUrl: str(i.artworkUrl),
      duration: num(i.duration),
      track: i.track,
      ...(i.queued === true && { queued: true }),
      ...(i.autoplay === true && { autoplay: true }),
      ...(typeof i.place === 'number' && i.place >= 0 && { place: i.place })
    }))
  if (items.length === 0) return null
  const context = parseContext(r.context)
  const repeat: NativeRepeat = r.repeat === 'all' || r.repeat === 'one' ? r.repeat : 'off'
  return {
    items,
    index: Math.min(Math.max(0, num(r.index)), items.length - 1),
    position: Math.max(0, num(r.position)),
    playing: r.playing === true,
    repeat,
    shuffle: r.shuffle === true,
    contextName: typeof r.contextName === 'string' && r.contextName ? r.contextName : undefined,
    ...(context && { context })
  }
}

export function parseNow(raw: unknown): NativeNow | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.uid !== 'string' || !r.uid || typeof r.status !== 'string' || !STATES.has(r.status)) return null
  return { uid: r.uid, count: num(r.count), status: r.status as NativeNow['status'], position: Math.max(0, num(r.position)), duration: Math.max(0, num(r.duration)), ...(r.changed === true && { changed: true }) }
}

/** Maps a raw native `event` payload to a typed event; malformed payloads give null. */
export function parseEvent(raw: unknown): NativePlayerEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  switch (r.type) {
    case 'state':
      return typeof r.status === 'string' && STATES.has(r.status) ? { type: 'state', status: r.status as 'idle' } : null
    case 'position':
      return { type: 'position', position: Math.max(0, num(r.position)), duration: Math.max(0, num(r.duration)) }
    case 'index':
      return typeof r.uid === 'string' && r.uid ? { type: 'index', uid: r.uid } : null
    case 'error':
      return { type: 'error', message: str(r.message), ...(r.waiting === true ? { waiting: true } : {}) }
    case 'queue': {
      const snapshot = parseSnapshot(r.snapshot)
      return snapshot ? { type: 'queue', snapshot } : null
    }
    case 'liked':
      return typeof r.trackId === 'string' ? { type: 'liked', trackId: r.trackId, liked: r.liked === true } : null
    case 'command':
      return r.kind === 'shuffle' || r.kind === 'repeat' ? { type: 'command', kind: r.kind } : null
    case 'connect':
      return { type: 'connect', event: r.event }
    case 'remoteVolume':
      return typeof r.volume === 'number' && Number.isFinite(r.volume) ? { type: 'remoteVolume', volume: Math.min(1, Math.max(0, r.volume)) } : null
    case 'remoteMuted':
      return { type: 'remoteMuted', muted: r.muted === true }
    case 'remoteTransport':
      return typeof r.action === 'string' && TRANSPORT.has(r.action as RemoteTransportAction)
        ? { type: 'remoteTransport', action: r.action as RemoteTransportAction, position: Math.max(0, num(r.position)) }
        : null
    default:
      return null
  }
}

/**
 * Wraps the plugin in the platform-neutral NativePlayer. Never throws; only `auth.get` and `auth.refresh` reject.
 *
 * Takes the plugin boxed in a plain object: Capacitor plugins are Proxies that answer *any*
 * property (including `then`), so a Promise must never resolve to the plugin itself.
 * Calls are chained on one promise so they reach native in call order.
 */
export function createNativePlayer(box: Promise<{ plugin: NocturneNativePlugin }>): NativePlayer {
  box.catch(() => undefined) // plugin unavailable: every call below becomes a no-op
  let chain: Promise<unknown> = Promise.resolve()
  const call = (fn: (p: NocturneNativePlugin) => Promise<unknown>): void => {
    chain = chain.then(() => box.then(({ plugin }) => fn(plugin))).catch(() => undefined)
  }
  const listeners = new Set<(e: NativePlayerEvent) => void>()
  const authListeners = new Set<(e: NativeAuthEvent) => void>()
  let subscribed = false
  let resyncing: Promise<NativeNow | null> | null = null
  const listen = (plugin: NocturneNativePlugin): Promise<unknown> =>
    plugin.addListener('event', (raw) => {
      const e = parseEvent(raw)
      if (e) listeners.forEach((l) => l(e))
      const auth = parseAuthEvent(raw)
      if (auth) authListeners.forEach((l) => l(auth))
    })
  const subscribe = (): void => {
    if (subscribed) return
    subscribed = true
    box
      .then(({ plugin }) => listen(plugin))
      .catch(() => {
        subscribed = false
      })
  }
  // Reads wait for the calls already queued, so they see a session set just before.
  const auth: NativeAuth = {
    async get() {
      await chain
      const { plugin } = await box
      return parseTokens((await plugin.getAuth()).session)
    },
    async set(tokens) {
      call((p) => p.setAuth({ session: tokens }))
      await chain
    },
    async refresh() {
      const unreachable = (): ApiError => new ApiError('network', t('err.network'))
      let res: { session?: unknown; ended?: unknown }
      try {
        await chain
        const { plugin } = await box
        res = await plugin.refreshAuth()
      } catch {
        // Offline, or a native module that predates refreshAuth.
        throw unreachable()
      }
      if (typeof res?.ended === 'string') return { ended: res.ended }
      const tokens = parseTokens(res?.session)
      if (!tokens) throw unreachable()
      return { tokens }
    },
    on(listener) {
      authListeners.add(listener)
      subscribe()
      return () => {
        authListeners.delete(listener)
      }
    }
  }
  const connect: NativeConnect = {
    async session() {
      await chain
      const { plugin } = await box
      const s = await plugin.connectSession()
      return { id: str(s.id), ...(typeof s.volume === 'number' && { volume: s.volume, muted: s.muted === true }) }
    },
    async attach(session) {
      call((p) => p.connectAttach(session))
      await chain
    },
    async detach() {
      call((p) => p.connectDetach())
      await chain
    },
    setVolume: (volume, muted) => call((p) => p.connectVolume({ volume, muted }))
  }
  return {
    auth,
    connect,
    setQueue(items, index, opts: SetQueueOptions = {}) {
      call((p) => p.setQueue({ items, index, play: opts.play, startAt: opts.startAt ?? 0, reset: opts.reset === true, context: opts.context ?? null }))
    },
    play: () => call((p) => p.play()),
    pause: () => call((p) => p.pause()),
    seek: (position) => call((p) => p.seek({ position })),
    setVolume: (volume) => call((p) => p.setVolume({ volume })),
    setKaraoke: (on) => call((p) => p.setKaraoke({ on })),
    setRepeat: (mode) => call((p) => p.setRepeat({ mode })),
    setShuffle: (on) => call((p) => p.setShuffle({ on })),
    setPauseAtEnd: (on) => call((p) => p.setPauseAtEnd({ on })),
    stop: () => call((p) => p.stop()),
    setLiked: (trackId, liked) => call((p) => p.setLiked({ trackId, liked })),
    setLyricsInCar: (enabled) => call((p) => p.setLyricsInCar({ enabled })),
    setAppTheme: (theme) => call((p) => p.setAppTheme({ theme: theme.theme, accent: theme.accent ?? '' })),
    setEq: (eq) => call((p) => p.setEq({ enabled: eq.enabled, preamp: eq.preamp, gains: eq.gains })),
    setSound: ({ levelling, automix }) => call((p) => p.setSound({ levelling, automix })),
    setRemoteControl: (state) => call((p) => p.setRemoteControl(state)),
    async getSnapshot() {
      try {
        const { plugin } = await box
        return parseSnapshot((await plugin.getSnapshot()).snapshot)
      } catch {
        return null
      }
    },
    resync() {
      resyncing ??= (async () => {
        try {
          await chain
          const { plugin } = await box
          const res = await plugin.resync()
          // Native lost our subscription (the page was loaded twice): without it the screen would stay frozen.
          if (res.listening === false && subscribed) await listen(plugin)
          return parseNow(res.now)
        } catch {
          return null
        } finally {
          resyncing = null
        }
      })()
      return resyncing
    },
    on(listener) {
      listeners.add(listener)
      subscribe()
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
