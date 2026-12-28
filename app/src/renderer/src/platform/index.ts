import { defaultDeviceName } from '../lib/deviceName'
import { getLocale } from '../i18n'
import { createNativeGlass, type NativeGlass, type NocturneGlassPlugin } from './nativeGlass'
import type { NocturneBridge, WindowState } from '../../../shared/ipc'
import { createNativePlayer, type NocturneNativePlugin } from './nativePlayer'
import type { NativePlayer } from './nativePlayerTypes'
import { capacitorSaveOrShare, desktopSaveOrShare, webSaveOrShare, type SaveOrShareImage } from './saveImage'
import { createNativeDiagnostics, createWebDiagnostics, type DiagnosticsPlugin, type NativeDiagnostics } from './diagnostics'
import { createInstagramStoryShare, type InstagramStoryShare, type NocturneSharePlugin } from './instagramStory'
import { createNativeUpdates, type NativeUpdates, type NocturneUpdatesPlugin } from './nocturneUpdates'
import { createAndroidSelfUpdate, createDesktopSelfUpdate, type SelfUpdate, type UpdatesInstallPlugin } from './selfUpdate'
import { createNativeOffline, type NocturneOfflinePlugin } from './nativeOffline'
import { createNativePush, type NocturnePushPlugin } from './nativePush'
import { createDesktopBackend } from './offline/desktopBackend'
import { createIdbBackend } from './offline/idbBackend'
import { idbAvailable } from './offline/kv'
import { idbMetaStore } from './offline/meta'
import type { MetaStore, NativeOffline, OfflineBackend } from './offline/types'
import type { PushAdapter, PushReason } from './push'
import { createWebPush, webPushReason } from './webPush'

export type { NativeUpdates } from './nocturneUpdates'
export type { MetaStore, NativeOffline, OfflineBackend } from './offline/types'
export type { NativeDiagnostics, CrashReport } from './diagnostics'
export type { InstagramStoryShare } from './instagramStory'
export type { ImageIntent, ImageResult, SaveOrShareImage } from './saveImage'
export type { NativePlayer, NativePlayerEvent, NativeQueueItem, NativeSnapshot } from './nativePlayerTypes'

export type PlatformKind = 'desktop' | 'android' | 'ios' | 'web'

export type RepeatMode = 'off' | 'all' | 'one'

export interface NowPlayingInfo {
  /** Stable track identity (lets native tell "same track restarted" from "new track"). */
  id?: string
  title: string
  artist: string
  album: string
  artworkUrl?: string
  /** Seconds. */
  duration: number
  /** Seconds, valid now; native extrapolates while playing. */
  position: number
  /** True while playing or buffering (play intent). */
  playing: boolean
  /** Stalled while `playing`: the position does not advance. */
  buffering?: boolean
  hasPrev: boolean
  hasNext: boolean
  liked?: boolean
  shuffle?: boolean
  repeat?: RepeatMode
}

export type RemoteCommand =
  | 'play' | 'pause' | 'toggle' | 'next' | 'previous' | 'stop' | 'like' | 'shuffle' | 'repeat'
  | { seekTo: number }

export interface NativeNowPlaying {
  update(info: NowPlayingInfo): void
  clear(): void
  onCommand(listener: (cmd: RemoteCommand) => void): () => void
}

export interface SecureStorage {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface Platform {
  kind: PlatformKind
  secure: SecureStorage
  /** True when secrets are encrypted at rest by the OS. */
  secureAtRest(): Promise<boolean>
  /**
   * Hosted web only: the origin that serves both the app and the API (`location.origin`).
   * When set, the server field is hidden and the session lives in an HttpOnly cookie.
   */
  hostedOrigin: string | null
  window: NocturneBridge['window'] | null
  openExternal(url: string): Promise<void>
  /** Export a rendered PNG: share sheet (mobile), save dialog / clipboard (desktop), Web Share or download (web). */
  saveOrShareImage: SaveOrShareImage
  /** Android / iOS apps only: open Instagram's "Add to story" with a sticker + background colours. */
  shareInstagramStory?: InstagramStoryShare | null
  /** Native now-playing controls (Android Media3 session). Desktop and iOS use navigator.mediaSession. */
  nativeNowPlaying: NativeNowPlaying | null
  /**
   * Android only: the Media3 ExoPlayer service (also serves Android Auto). When set, the player store
   * drives it instead of the WebView `<audio>` element. Null on desktop, iOS and web.
   */
  nativePlayer?: NativePlayer | null
  /** Android only: background update check (WorkManager) + "update available" notification. */
  nativeUpdates?: NativeUpdates | null
  /** What went wrong, to be sent. Android: with the crashes the native handler stored and the scrubbed log ring. */
  diagnostics?: NativeDiagnostics | null
  /**
   * Desktop only: show a native "update available" notification; clicking it focuses the window
   * and opens `url`. Resolves false when notifications are unsupported or the call fails.
   */
  notifyUpdate?: ((info: { version: string; url: string }) => Promise<boolean>) | null
  /** Messages of friends with the app closed; `pushReason` says why where there is none. */
  push?: PushAdapter | null
  pushReason?: PushReason
  /** Windows only: a notification of the system for a message, with the app open behind other windows. False when it cannot be. */
  notifyMessage?: ((message: { title: string; body: string; from: string }) => Promise<boolean>) | null
  /** Somebody touched one of those. */
  onMessageTapped?: (fn: (from: string) => void) => () => void
  /** Windows only: that conversation has been opened, and its notification goes away. */
  clearMessage?: ((from: string) => void) | null
  /** Android / Windows: download the update in the app and hand it to the installer (see selfUpdate.ts). */
  selfUpdate?: SelfUpdate | null
  /**
   * Offline playback storage. `native` (Android): the Media3 cache + DownloadManager own the audio;
   * `backend` (desktop main process, web/iOS IndexedDB) stores it for the renderer's queue; `meta` keeps the
   * track JSON, lyrics and covers of stored tracks (every platform, WebView/browser storage).
   */
  offline?: { native: NativeOffline | null; backend: OfflineBackend | null; meta: MetaStore | null }
  /** The bars at the bottom of an iPhone, made by the system with its Liquid Glass. */
  nativeGlass?: NativeGlass
}

function webDiagnostics(kind: PlatformKind): NativeDiagnostics {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  return createWebDiagnostics({ version: __APP_VERSION__, os: ua.slice(0, 200), device: defaultDeviceName(kind, ua) })
}

function isCapacitor(name: 'android' | 'ios'): boolean {
  const cap = (globalThis as { Capacitor?: { getPlatform?: () => string; isNativePlatform?: () => boolean } }).Capacitor
  return Boolean(cap?.isNativePlatform?.() && cap.getPlatform?.() === name)
}

/** App-local NocturneShare plugin (Android: NocturneSharePlugin.java, iOS: NocturneShare.swift). */
function instagramShare(): InstagramStoryShare {
  return createInstagramStoryShare(
    import('@capacitor/core').then(({ registerPlugin }) => ({ plugin: registerPlugin<NocturneSharePlugin>('NocturneShare') }))
  )
}

function isAndroid(): boolean {
  return isCapacitor('android')
}

function isIos(): boolean {
  return isCapacitor('ios')
}

/** Dev/web fallback: tokens live in sessionStorage only (cleared with the tab). */
function sessionStorageSecure(): SecureStorage {
  const prefix = 'nocturne.secure.'
  return {
    async get(key) {
      try {
        return sessionStorage.getItem(prefix + key)
      } catch {
        return null
      }
    },
    async set(key, value) {
      sessionStorage.setItem(prefix + key, value)
    },
    async delete(key) {
      sessionStorage.removeItem(prefix + key)
    }
  }
}

/** Hosted mode: nothing secret is ever written to browser storage (the refresh token is an HttpOnly cookie). */
function noopSecure(): SecureStorage {
  return {
    async get() {
      return null
    },
    async set() {
      /* intentionally not persisted */
    },
    async delete() {
      /* nothing stored */
    }
  }
}

/** An account id, as the shell may send it back. */
const SENDER = /^[A-Za-z0-9_-]{1,64}$/

function desktopPlatform(bridge: NocturneBridge): Platform {
  let atRest: Promise<boolean> | null = null
  return {
    kind: 'desktop',
    secure: bridge.secure,
    secureAtRest: () => (atRest ??= bridge.app.info().then((i) => i.secureStorage, () => false)),
    hostedOrigin: null,
    window: bridge.window,
    openExternal: (url) => bridge.app.openExternal(url),
    selfUpdate: bridge.update ? createDesktopSelfUpdate(bridge.update) : null,
    saveOrShareImage: desktopSaveOrShare(bridge),
    nativeNowPlaying: null,
    nativeUpdates: null,
    diagnostics: webDiagnostics('desktop'),
    offline: {
      native: null,
      backend: bridge.offline ? createDesktopBackend(bridge.offline) : idbAvailable() ? createIdbBackend() : null,
      meta: idbAvailable() ? idbMetaStore() : null
    },
    notifyUpdate: async (info) => {
      try {
        return typeof bridge.app.notifyUpdate === 'function' ? (await bridge.app.notifyUpdate({ ...info, locale: getLocale() })) === true : false
      } catch {
        return false
      }
    },
    push: null,
    pushReason: 'desktopApp',
    notifyMessage: async (message) => {
      try {
        return typeof bridge.app.notifyMessage === 'function' ? (await bridge.app.notifyMessage(message)) === true : false
      } catch {
        return false
      }
    },
    clearMessage: (from) => {
      void bridge.app.clearMessage?.(from).catch(() => undefined)
    },
    onMessageTapped: (fn) =>
      bridge.app.onMessageTapped?.((from) => {
        if (typeof from === 'string' && SENDER.test(from)) fn(from)
      }) ?? (() => undefined)
  }
}

function androidPlatform(): Platform {
  // Capacitor plugins are Proxies that forward *any* property (including `then`) to native code,
  // so a Promise must never resolve to a plugin directly: wrap it in a plain object.
  const storageBox = import('@aparajita/capacitor-secure-storage').then(async ({ SecureStorage }) => {
    await SecureStorage.setKeyPrefix('nocturne_')
    return { plugin: SecureStorage }
  })
  // App-local Media3 plugin (android/.../media/NocturneMediaPlugin.java), registered in MainActivity.
  const mediaBox = import('@capacitor/core').then(({ registerPlugin }) => ({
    plugin: registerPlugin<NocturneNativePlugin>('NocturneMedia')
  }))
  // App-local update-check plugin (android/.../updates/NocturneUpdatesPlugin.java), registered in MainActivity.
  const updatesBox = import('@capacitor/core').then(({ registerPlugin }) => ({
    plugin: registerPlugin<NocturneUpdatesPlugin & UpdatesInstallPlugin>('NocturneUpdates')
  }))

  const diagBox = import('@capacitor/core').then(({ registerPlugin }) => ({
    plugin: registerPlugin<DiagnosticsPlugin>('NocturneDiag')
  }))
  // App-local offline plugin (android/.../media/NocturneOfflinePlugin.java): downloads + automatic cache.
  const offlineBox = import('@capacitor/core').then(({ registerPlugin }) => ({
    plugin: registerPlugin<NocturneOfflinePlugin>('NocturneOffline')
  }))
  // App-local push plugin (android/.../push/NocturnePushPlugin.java): messages of friends with the app closed.
  const pushBox = import('@capacitor/core').then(({ registerPlugin }) => ({
    plugin: registerPlugin<NocturnePushPlugin>('NocturnePush')
  }))

  return {
    kind: 'android',
    secure: {
      get: async (key) => {
        const { plugin: s } = await storageBox
        const v = await s.get(key)
        return typeof v === 'string' ? v : null
      },
      set: async (key, value) => (await storageBox).plugin.set(key, value),
      delete: async (key) => {
        await (await storageBox).plugin.remove(key)
      }
    },
    secureAtRest: async () => true,
    hostedOrigin: null,
    window: null,
    openExternal: async (url) => {
      window.open(url, '_blank', 'noopener,noreferrer')
    },
    // The Media3 service now owns playback and the system controls (see nativePlayer); the legacy
    // WebView-mirroring now-playing bridge is not used on Android any more.
    nativeNowPlaying: null,
    nativePlayer: createNativePlayer(mediaBox),
    nativeUpdates: createNativeUpdates(updatesBox),
    selfUpdate: createAndroidSelfUpdate(updatesBox),
    diagnostics: createNativeDiagnostics(diagBox),
    notifyUpdate: null,
    push: createNativePush(pushBox),
    offline: { native: createNativeOffline(offlineBox), backend: null, meta: idbAvailable() ? idbMetaStore() : null },
    saveOrShareImage: capacitorSaveOrShare(),
    shareInstagramStory: instagramShare()
  }
}

/**
 * iOS (Capacitor, sideloaded .ipa). Keychain secure storage; background audio is the WKWebView
 * <audio> element (AVAudioSession .playback, see AppDelegate.swift) and the lock-screen /
 * Control Center controls come from navigator.mediaSession, so there is no native now-playing
 * plugin. No in-app install or background update check: the update banner opens the release page.
 */
function iosPlatform(): Platform {
  const storageBox = import('@aparajita/capacitor-secure-storage').then(async ({ SecureStorage }) => {
    await SecureStorage.setKeyPrefix('nocturne_')
    return { plugin: SecureStorage }
  })
  return {
    kind: 'ios',
    secure: {
      get: async (key) => {
        const { plugin: s } = await storageBox
        const v = await s.get(key)
        return typeof v === 'string' ? v : null
      },
      set: async (key, value) => (await storageBox).plugin.set(key, value),
      delete: async (key) => {
        await (await storageBox).plugin.remove(key)
      }
    },
    secureAtRest: async () => true,
    hostedOrigin: null,
    window: null,
    openExternal: async (url) => {
      window.open(url, '_blank', 'noopener,noreferrer')
    },
    nativeNowPlaying: null,
    nativeUpdates: null,
    notifyUpdate: null,
    push: null,
    pushReason: 'iosApp',
    diagnostics: webDiagnostics('ios'),
    offline: { native: null, backend: idbAvailable() ? createIdbBackend() : null, meta: idbAvailable() ? idbMetaStore() : null },
    saveOrShareImage: capacitorSaveOrShare(),
    shareInstagramStory: instagramShare(),
    nativeGlass: createNativeGlass(
      import('@capacitor/core').then(({ registerPlugin }) => ({ plugin: registerPlugin<NocturneGlassPlugin>('NocturneGlass') }))
    )
  }
}

function webPlatform(): Platform {
  const hostedOrigin = import.meta.env.VITE_HOSTED === 'true' && typeof location !== 'undefined' ? location.origin : null
  return {
    kind: 'web',
    secure: hostedOrigin ? noopSecure() : sessionStorageSecure(),
    secureAtRest: async () => false,
    hostedOrigin,
    window: null,
    openExternal: async (url) => {
      window.open(url, '_blank', 'noopener,noreferrer')
    },
    nativeNowPlaying: null,
    nativeUpdates: null,
    notifyUpdate: null,
    diagnostics: webDiagnostics('web'),
    push: hostedOrigin ? createWebPush() : null,
    pushReason: webPushReason(),
    offline: { native: null, backend: idbAvailable() ? createIdbBackend() : null, meta: idbAvailable() ? idbMetaStore() : null },
    saveOrShareImage: webSaveOrShare()
  }
}

export function detectPlatform(): Platform {
  if (typeof window !== 'undefined' && window.nocturne) return desktopPlatform(window.nocturne)
  if (isAndroid()) return androidPlatform()
  if (isIos()) return iosPlatform()
  return webPlatform()
}

export const platform: Platform = detectPlatform()

export type { WindowState }
