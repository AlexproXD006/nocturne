import type { PluginListenerHandle } from '@capacitor/core'
import { PushError, type PushAdapter, type PushStatus, type PushTarget } from './push'

/**
 * JS side of the app-local Capacitor plugin `NocturnePush`
 * (android/app/src/main/java/es/alexcloudweb/nocturne/push/NocturnePushPlugin.java):
 * Web Push through the phone's Google Play services; the notification itself is drawn natively.
 */
export interface NocturnePushPlugin {
  getState(): Promise<{ state?: string } | undefined>
  enable(options: { key: string }): Promise<{ endpoint?: string; p256dh?: string; auth?: string } | undefined>
  disable(): Promise<{ endpoint?: string } | undefined>
  clear(options: { from: string }): Promise<void>
  addListener(event: 'tapped' | 'changed', listener: (e: unknown) => void): Promise<PluginListenerHandle>
}

const STATUSES: readonly PushStatus[] = ['on', 'off', 'denied', 'unsupported']
const FRIEND_ID = /^[A-Za-z0-9_-]{1,64}$/

function text(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

function parseTarget(raw: unknown): PushTarget | null {
  const r = (raw ?? {}) as Record<string, unknown>
  const endpoint = text(r.endpoint)
  const p256dh = text(r.p256dh)
  const auth = text(r.auth)
  return endpoint && p256dh && auth ? { endpoint, keys: { p256dh, auth } } : null
}

function parseFrom(raw: unknown): string | null {
  const from = (raw as { from?: unknown } | null | undefined)?.from
  return typeof from === 'string' && FRIEND_ID.test(from) ? from : null
}

/**
 * One event of the plugin, listened to only once somebody subscribes: until then the plugin keeps it.
 * What arrives while nobody is subscribed any more waits for the next one.
 */
function relay<T>(box: Promise<{ plugin: NocturnePushPlugin }>, event: 'tapped' | 'changed', parse: (raw: unknown) => T | null): (fn: (value: T) => void) => () => void {
  const listeners = new Set<(value: T) => void>()
  const pending: T[] = []
  let subscribed: Promise<unknown> | null = null
  const tell = (fn: (value: T) => void, value: T): void => {
    try {
      fn(value)
    } catch {
      /* listener bug: keep the others going */
    }
  }
  return (fn) => {
    listeners.add(fn)
    subscribed ??= box
      .then(({ plugin }) =>
        plugin.addListener(event, (raw) => {
          const value = parse(raw)
          if (value === null) return
          if (listeners.size === 0) pending.push(value)
          for (const l of listeners) tell(l, value)
        })
      )
      .catch(() => undefined)
    for (const value of pending.splice(0)) tell(fn, value)
    return () => {
      listeners.delete(fn)
    }
  }
}

/** Android Web Push. Only `enable` rejects (with a PushError). */
export function createNativePush(box: Promise<{ plugin: NocturnePushPlugin }>): PushAdapter {
  box.catch(() => undefined) // plugin unavailable: it reads as unsupported
  return {
    asks: false,
    async status() {
      try {
        const res = await (await box).plugin.getState()
        return STATUSES.find((s) => s === res?.state) ?? 'unsupported'
      } catch {
        return 'unsupported'
      }
    },
    async enable(key) {
      const server = await key()
      let res: unknown
      try {
        res = await (await box).plugin.enable({ key: server })
      } catch (err) {
        throw new PushError((err as { code?: unknown } | null | undefined)?.code === 'denied' ? 'denied' : 'unavailable')
      }
      const target = parseTarget(res)
      if (!target) throw new PushError('unavailable')
      return target
    },
    async disable() {
      try {
        const res = await (await box).plugin.disable()
        return text(res?.endpoint)
      } catch {
        return null
      }
    },
    clear(from) {
      void box.then(({ plugin }) => plugin.clear({ from })).catch(() => undefined)
    },
    onTapped: relay(box, 'tapped', parseFrom),
    onChanged: relay(box, 'changed', parseTarget)
  }
}
