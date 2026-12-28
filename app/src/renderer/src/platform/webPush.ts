import { CHANGED, chatTag, isId, TAPPED } from '../../../sw/push'
import { onIos } from '../lib/ios'
import { inBrowserTab } from './appLinks'
import { PushError, type PushAdapter, type PushReason, type PushTarget } from './push'

/** The worker is registered once the page has loaded (serviceWorker.ts). Without one there is nothing to wait for. */
const WORKER_MS = 10_000

const bytes = (base64url: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(base64url.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

function sameKey(sub: PushSubscription, key: Uint8Array): boolean {
  const theirs = sub.options.applicationServerKey
  if (!theirs || theirs.byteLength !== key.length) return false
  return new Uint8Array(theirs).every((b, i) => b === key[i])
}

function targetOf(sub: PushSubscription): PushTarget {
  const { endpoint, keys } = sub.toJSON()
  if (!endpoint || !keys?.['p256dh'] || !keys['auth']) throw new PushError('unavailable')
  return { endpoint, keys: { p256dh: keys['p256dh'], auth: keys['auth'] } }
}

/** Safari only has it on an iPhone once the page has been added to the Home Screen. */
export function webPushReason(): PushReason {
  return onIos() && inBrowserTab() ? 'homeScreen' : 'here'
}

/** The browser's own Web Push, with the worker of the hosted player (src/sw/sw.ts). Null where there is none. */
export function createWebPush(): PushAdapter | null {
  if (typeof window === 'undefined' || !window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return null
  const container = navigator.serviceWorker
  const worker = (): Promise<ServiceWorkerRegistration | null> => Promise.race([container.ready, new Promise<null>((r) => setTimeout(r, WORKER_MS, null))])
  const present = async (): Promise<ServiceWorkerRegistration | undefined> => container.getRegistration(import.meta.env.BASE_URL)

  const listen = (fn: (data: { type?: unknown; from?: unknown }) => void): (() => void) => {
    const on = (e: MessageEvent): void => fn((e.data ?? {}) as { type?: unknown })
    container.addEventListener('message', on)
    container.startMessages()
    return () => container.removeEventListener('message', on)
  }
  const close = async (tag?: string): Promise<void> => {
    const shown = (await (await present())?.getNotifications(tag ? { tag } : undefined)) ?? []
    shown.forEach((n) => n.close())
  }

  return {
    asks: true,
    async status() {
      if (Notification.permission === 'denied') return 'denied'
      const reg = await worker()
      if (!reg) return 'unsupported'
      return Notification.permission === 'granted' && (await reg.pushManager.getSubscription()) ? 'on' : 'off'
    },
    async enable(key) {
      // Before anything that takes time: browsers only let a page ask while the touch is recent.
      const allowed = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission
      if (allowed !== 'granted') throw new PushError('denied')
      const applicationServerKey = bytes(await key())
      const reg = await worker()
      if (!reg) throw new PushError('unavailable')
      try {
        const had = await reg.pushManager.getSubscription()
        if (had && sameKey(had, applicationServerKey)) return targetOf(had)
        // The server has other keys now: the old address only takes what the old ones sign.
        await had?.unsubscribe()
        return targetOf(await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }))
      } catch (err) {
        throw new PushError(err instanceof DOMException && err.name === 'NotAllowedError' ? 'denied' : 'unavailable')
      }
    },
    async disable() {
      try {
        await close()
        const sub = await (await present())?.pushManager.getSubscription()
        await sub?.unsubscribe()
        return sub?.endpoint ?? null
      } catch {
        return null
      }
    },
    clear: (from) => void close(chatTag(from)).catch(() => undefined),
    onTapped: (fn) => listen(({ type, from }) => type === TAPPED && isId(from) && fn(from)),
    onChanged: (fn) =>
      listen(({ type }) => {
        if (type !== CHANGED) return
        void (async () => {
          const sub = await (await present())?.pushManager.getSubscription()
          if (sub) fn(targetOf(sub))
        })().catch(() => undefined)
      })
  }
}
