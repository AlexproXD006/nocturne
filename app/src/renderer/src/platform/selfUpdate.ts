import type { PluginListenerHandle } from '@capacitor/core'
import type { NocturneBridge } from '../../../shared/ipc'

/** What the update feed gives the app to install (absolute HTTPS link + the feed's SHA-256). */
export interface SelfUpdateRequest {
  url: string
  sha256: string
  version: string
}

/**
 * In-app updates: download the new build inside the app (verified against the feed's SHA-256) and hand it
 * to the installer. Android: the system installer asks "Install?". Windows: the installer runs silently and
 * reopens the app. Elsewhere (Linux, portable, iOS, web) it is absent and the banner opens the link instead.
 */
export interface SelfUpdate {
  supported(): Promise<boolean>
  /** `onProgress` gets 0..1, or null when the size is unknown. Rejects on network / checksum errors. */
  download(req: SelfUpdateRequest, onProgress: (fraction: number | null) => void): Promise<void>
  /**
   * 'needsPermission' (Android): installing apps is not allowed yet; with `ask` (default) the "install unknown
   * apps" setting was opened. `ask: false` only checks (automatic retry when the user comes back).
   */
  install(opts?: { ask?: boolean }): Promise<'started' | 'needsPermission'>
}

export function fraction(received: number, total: number): number | null {
  if (!(total > 0)) return null
  return Math.max(0, Math.min(1, received / total))
}

/** The Android side of the NocturneUpdates plugin used here. */
export interface UpdatesInstallPlugin {
  download(options: SelfUpdateRequest): Promise<void>
  install(options?: { ask?: boolean }): Promise<{ started?: boolean; needsPermission?: boolean } | undefined>
  addListener(event: 'downloadProgress', listener: (e: { received?: number; total?: number }) => void): Promise<PluginListenerHandle>
}

export function createAndroidSelfUpdate(box: Promise<{ plugin: UpdatesInstallPlugin }>): SelfUpdate {
  return {
    supported: async () => {
      try {
        const { plugin } = await box
        return typeof plugin.download === 'function'
      } catch {
        return false
      }
    },
    async download(req, onProgress) {
      const { plugin } = await box
      let handle: PluginListenerHandle | null = null
      try {
        handle = await plugin
          .addListener('downloadProgress', (e) => onProgress(fraction(Number(e?.received) || 0, Number(e?.total) || 0)))
          .catch(() => null)
        await plugin.download(req)
      } finally {
        void handle?.remove()
      }
    },
    async install(opts) {
      const res = await (await box).plugin.install({ ask: opts?.ask !== false })
      return res?.needsPermission ? 'needsPermission' : 'started'
    }
  }
}

export function createDesktopSelfUpdate(update: NonNullable<NocturneBridge['update']>): SelfUpdate {
  return {
    supported: () => update.supported().catch(() => false),
    async download(req, onProgress) {
      const off = update.onProgress((p) => onProgress(fraction(p.received, p.total)))
      try {
        await update.download(req)
      } finally {
        off()
      }
    },
    async install() {
      await update.install()
      return 'started'
    }
  }
}
