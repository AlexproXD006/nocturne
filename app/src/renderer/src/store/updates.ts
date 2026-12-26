import { create } from 'zustand'
import { api, platform, useSession } from '../services'
import { buildUrl } from '../lib/url'
import { isNewerVersion, isPrerelease } from '../lib/version'
import { iosUpdateUrl } from '../platform/iosUpdates'

/** One platform entry from GET /v1/updates/{platform}. */
export interface LatestInfo {
  version: string
  url: string
  sha256?: string
  notes?: string
}

interface UpdatesState {
  /** True when the feed advertises a version newer than the installed build. */
  available: boolean
  latest: LatestInfo | null
  /** Absolute URL to open to download/install the update, or null. */
  downloadUrl: string | null
  /** A check is in flight. */
  checking: boolean
  /** At least one check has completed (success or failure). */
  checked: boolean
  /** Query the update feed for this build target. Never runs on web. Fails silently. */
  check(): Promise<void>
  /** check() after login/startup, and again every few hours; a no-op in between, or while an update is under way. */
  autoCheck(): void
  /**
   * In-app update: 'idle' → 'downloading' (progress 0..1, null = unknown size) → 'ready' (installer handed over or
   * waiting for the user) / 'error'. 'permission': Android asked to allow installing apps; install() again after.
   */
  phase: UpdatePhase
  progress: number | null
  /** Banner button: download in the app when possible (then install), else open the link like before. */
  start(): Promise<void>
  /** Hand the downloaded update to the installer (Android: system "Install?" dialog; Windows: install + reopen). */
  install(opts?: { ask?: boolean }): Promise<void>
}

export type UpdatePhase = 'idle' | 'downloading' | 'ready' | 'permission' | 'installing' | 'error'

/** The installed app version, from the `__APP_VERSION__` build-time define. */
function installedVersion(): string {
  return typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0'
}

/**
 * The feed to query, or null when updates don't apply (hosted/self-hosted web).
 * Pre-release Android/iOS/desktop builds follow the beta channel (`android-beta` / `ios-beta`), whose
 * feed always points at the newest of the latest beta and the latest stable.
 */
export function targetPlatform(installed: string = installedVersion()): string | null {
  if (platform.hostedOrigin) return null
  if (platform.kind === 'android') return isPrerelease(installed) ? 'android-beta' : 'android'
  if (platform.kind === 'desktop') return isPrerelease(installed) ? 'desktop-beta' : 'desktop'
  // iOS has its own feed (`ios` / `ios-beta`, like Android). The download link is overridden below
  // (release page / AltStore source), so only the version number is used.
  if (platform.kind === 'ios') return isPrerelease(installed) ? 'ios-beta' : 'ios'
  return null // web: the browser app updates itself
}

export { compareVersions, isNewerVersion, isPrerelease } from '../lib/version'

/** An app that stays open for days hears about new versions too. */
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000
/** When the feed last answered. A check that failed (offline) counts for nothing. */
let lastAnswer = -Infinity

export const useUpdates = create<UpdatesState>((set, get) => ({
  available: false,
  latest: null,
  downloadUrl: null,
  checking: false,
  checked: false,
  phase: 'idle',
  progress: null,

  async check() {
    const target = targetPlatform()
    if (!target) {
      set({ checked: true })
      return
    }
    set({ checking: true })
    try {
      // Servers older than 1.1.6-beta.3 have no desktop beta feed (404): ask the stable one instead.
      const latest = await api.checkUpdate(target).catch((e: unknown) => {
        if (target === 'desktop-beta') return api.checkUpdate('desktop')
        throw e
      })
      const s = useSession.getState()
      const serverUrl = s.session?.serverUrl || s.lastServerUrl
      const available = isNewerVersion(latest.version, installedVersion())
      // iOS cannot install in-app: point at the release page / AltStore source instead.
      const downloadUrl = platform.kind === 'ios'
        ? iosUpdateUrl(isPrerelease(installedVersion()))
        : serverUrl && latest.url ? buildUrl(serverUrl, latest.url) : null
      lastAnswer = Date.now()
      set({ latest, available, downloadUrl, checking: false, checked: true })
    } catch {
      // Offline / 404 / feed unavailable: stay quiet.
      set({ checking: false, checked: true })
    }
  },

  autoCheck() {
    const { checking, phase } = get()
    if (checking || (phase !== 'idle' && phase !== 'error') || Date.now() - lastAnswer < CHECK_EVERY_MS) return
    void get().check()
  },

  async start() {
    const { latest, downloadUrl, phase } = get()
    if (!latest || !downloadUrl) return
    if (phase === 'downloading' || phase === 'installing') return
    if (phase === 'ready' || phase === 'permission') return get().install()
    const su = platform.selfUpdate
    const inApp = Boolean(su && latest.sha256 && /^https:/i.test(downloadUrl) && (await su.supported()))
    if (!su || !inApp || !latest.sha256) {
      await platform.openExternal(downloadUrl)
      return
    }
    set({ phase: 'downloading', progress: 0 })
    try {
      await su.download({ url: downloadUrl, sha256: latest.sha256, version: latest.version }, (progress) => set({ progress }))
    } catch {
      set({ phase: 'error', progress: null })
      return
    }
    set({ phase: 'ready', progress: 1 })
    // Android: the system installer *is* the "Install?" question, so open it straight away.
    if (platform.kind === 'android') await get().install()
  },

  async install(opts) {
    const su = platform.selfUpdate
    if (!su) return
    const { phase } = get()
    if (phase !== 'ready' && phase !== 'permission') return
    set({ phase: 'installing' })
    try {
      const res = await su.install(opts)
      set({ phase: res === 'needsPermission' ? 'permission' : 'ready' })
    } catch {
      set({ phase: 'error' })
    }
  }
}))

// Android: after allowing "install unknown apps" the user comes back to the app; carry on with the install.
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && useUpdates.getState().phase === 'permission') void useUpdates.getState().install({ ask: false })
  })
}
