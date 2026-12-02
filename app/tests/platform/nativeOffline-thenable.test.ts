import { describe, expect, it } from 'vitest'
import { createNativeOffline, type NocturneOfflinePlugin } from '../../src/renderer/src/platform/nativeOffline'

/**
 * Capacitor plugin proxies answer every property, including `then`, and on Android calling
 * an unknown method throws. If the proxy ever gets resolved through a Promise, `await` probes
 * `.then` and the call fails with '"NocturneOffline.then()" is not implemented on android'.
 */
function capacitorLikeProxy(impl: Partial<NocturneOfflinePlugin>): NocturneOfflinePlugin {
  return new Proxy({} as NocturneOfflinePlugin, {
    get(_t, prop) {
      if (prop in impl) return (impl as Record<string | symbol, unknown>)[prop]
      return () => {
        throw new Error(`"NocturneOffline.${String(prop)}()" is not implemented on android`)
      }
    }
  })
}

describe('createNativeOffline with a Capacitor-like proxy', () => {
  it('never resolves a promise with the proxy (no .then probing)', async () => {
    const plugin = capacitorLikeProxy({
      availability: async () => ({ available: ['a'], pinned: ['b'] }),
      network: async () => ({ online: false, unmetered: false }),
      state: async () => ({}) as never,
      download: async () => ({ accepted: 2, rejected: 0 })
    })
    const off = createNativeOffline(Promise.resolve({ plugin }))
    await expect(off.availability(['a', 'b'])).resolves.toEqual({ available: ['a'], pinned: ['b'] })
    await expect(off.network()).resolves.toEqual({ online: false, unmetered: false })
    await expect(off.download([{ id: 'x' }, { id: 'y' }] as never)).resolves.toEqual({ accepted: 2, rejected: 0 })
  })
})
