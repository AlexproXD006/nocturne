// Registers the service worker of the hosted web player (src/sw), so the app opens without a connection.
// `?sw=off` in the address is the way out: it removes the worker and its caches.
import { CACHE_PREFIX } from '../../../sw/strategy'
import type { OfflineState } from '../store/offline'

type Downloads = Pick<OfflineState, 'available'>

export interface DownloadsSource {
  getState(): Downloads
  subscribe(listener: (state: Downloads) => void): () => void
}

const warn = (e: unknown): void => console.warn('Service worker:', e)

/** Downloads live in browser storage: ask once, when there are any, for it not to be evicted. */
function keepDownloads(downloads: DownloadsSource): void {
  if (!navigator.storage?.persist) return
  const ask = (state: Downloads): boolean => {
    if (!Object.values(state.available).includes('pinned')) return false
    void navigator.storage.persist().catch(warn)
    return true
  }
  if (ask(downloads.getState())) return
  const stop = downloads.subscribe((state) => {
    if (ask(state)) stop()
  })
}

async function removeServiceWorker(scope: string): Promise<void> {
  for (const registration of await navigator.serviceWorker.getRegistrations()) {
    if (registration.scope !== scope) continue
    // It still controls this page: tell it to stop filling its caches.
    registration.active?.postMessage({ type: 'nocturne:unregister' })
    await registration.unregister()
  }
  const keys = await caches.keys()
  await Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX)).map((k) => caches.delete(k)))
}

export function registerServiceWorker(downloads: DownloadsSource): void {
  if (import.meta.env.VITE_HOSTED !== 'true' || !window.isSecureContext) return
  keepDownloads(downloads)
  if (!('serviceWorker' in navigator)) return
  const base = import.meta.env.BASE_URL
  if (new URLSearchParams(location.search).get('sw') === 'off') {
    void removeServiceWorker(new URL(base, location.origin).href).catch(warn)
    return
  }
  const register = (): void =>
    void navigator.serviceWorker.register(`${base}sw.js`, { scope: base, updateViaCache: 'none' }).catch(warn)
  // After 'load', so it does not compete with the first visit's downloads.
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}
