import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativePush, type NocturnePushPlugin } from '@/platform/nativePush'
import { PushError } from '@/platform/push'

const WIRE = { endpoint: 'https://push.example.com/abc', p256dh: 'BKey', auth: 'secret' }
const TARGET = { endpoint: WIRE.endpoint, keys: { p256dh: 'BKey', auth: 'secret' } }

function fakePlugin(over: Partial<Record<keyof NocturnePushPlugin, unknown>> = {}) {
  const handlers = new Map<string, (e: unknown) => void>()
  const plugin = {
    getState: vi.fn(async (): Promise<unknown> => ({ state: 'on' })),
    enable: vi.fn(async (): Promise<unknown> => WIRE),
    disable: vi.fn(async (): Promise<unknown> => ({ endpoint: WIRE.endpoint })),
    clear: vi.fn(async () => undefined),
    addListener: vi.fn(async (event: string, fn: (e: unknown) => void) => {
      handlers.set(event, fn)
      return { remove: async () => undefined }
    }),
    ...over
  }
  const push = createNativePush(Promise.resolve({ plugin: plugin as unknown as NocturnePushPlugin }))
  return { push, raw: plugin, fire: (event: string, e: unknown) => handlers.get(event)?.(e) }
}

const boom = (code?: string) => async (): Promise<never> => {
  throw Object.assign(new Error('native'), code ? { code } : {})
}

const settle = () => new Promise((r) => setTimeout(r, 0))

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor
  vi.doUnmock('@capacitor/core')
  vi.resetModules()
})

describe('createNativePush', () => {
  it('turns on without asking first', () => {
    expect(fakePlugin().push.asks).toBe(false)
  })

  it.each(['on', 'off', 'denied', 'unsupported'])('status: %s', async (state) => {
    const f = fakePlugin({ getState: vi.fn(async () => ({ state })) })
    await expect(f.push.status()).resolves.toBe(state)
  })

  it('status is unsupported when the answer is odd or the plugin fails', async () => {
    for (const answer of [undefined, null, {}, { state: 'maybe' }, { state: 1 }]) {
      await expect(fakePlugin({ getState: vi.fn(async () => answer) }).push.status()).resolves.toBe('unsupported')
    }
    await expect(fakePlugin({ getState: boom() }).push.status()).resolves.toBe('unsupported')
  })

  it('enable hands the key over and returns the subscription', async () => {
    const f = fakePlugin()
    await expect(f.push.enable(async () => 'vapid-key')).resolves.toEqual(TARGET)
    expect(f.raw.enable).toHaveBeenCalledWith({ key: 'vapid-key' })
  })

  it('enable rejects an incomplete answer as unavailable', async () => {
    for (const answer of [undefined, {}, { ...WIRE, endpoint: '' }, { ...WIRE, p256dh: 5 }, { endpoint: WIRE.endpoint, p256dh: 'BKey' }]) {
      const f = fakePlugin({ enable: vi.fn(async () => answer) })
      await expect(f.push.enable(async () => 'k')).rejects.toMatchObject({ name: 'PushError', code: 'unavailable' })
    }
  })

  it('enable turns rejections into PushError', async () => {
    await expect(fakePlugin({ enable: boom('denied') }).push.enable(async () => 'k')).rejects.toMatchObject({ code: 'denied' })
    for (const code of ['unavailable', 'UNIMPLEMENTED', undefined]) {
      const err = await fakePlugin({ enable: boom(code) }).push.enable(async () => 'k').catch((e: unknown) => e)
      expect(err).toBeInstanceOf(PushError)
      expect(err).toMatchObject({ code: 'unavailable' })
    }
  })

  it('disable returns the address there was, or null, and never rejects', async () => {
    await expect(fakePlugin().push.disable()).resolves.toBe(WIRE.endpoint)
    for (const answer of [undefined, {}, { endpoint: '' }, { endpoint: 3 }]) {
      await expect(fakePlugin({ disable: vi.fn(async () => answer) }).push.disable()).resolves.toBeNull()
    }
    await expect(fakePlugin({ disable: boom() }).push.disable()).resolves.toBeNull()
  })

  it('clear names the conversation and swallows a failure', async () => {
    const f = fakePlugin()
    f.push.clear('friend-1')
    await settle()
    expect(f.raw.clear).toHaveBeenCalledWith({ from: 'friend-1' })
    const g = fakePlugin({ clear: boom() })
    expect(() => g.push.clear('friend-1')).not.toThrow()
    await settle()
  })

  it('listens to the plugin only once somebody subscribes', async () => {
    const f = fakePlugin()
    await settle()
    expect(f.raw.addListener).not.toHaveBeenCalled()
    f.push.onTapped(() => undefined)
    f.push.onTapped(() => undefined)
    await settle()
    expect(f.raw.addListener).toHaveBeenCalledTimes(1)
    expect(f.raw.addListener).toHaveBeenCalledWith('tapped', expect.any(Function))
  })

  it('onTapped passes valid ids only', async () => {
    const f = fakePlugin()
    const fn = vi.fn()
    f.push.onTapped(fn)
    await settle()
    for (const e of [undefined, null, {}, { from: '' }, { from: 7 }, { from: 'a/b' }, { from: 'a b' }, { from: 'x'.repeat(65) }]) f.fire('tapped', e)
    expect(fn).not.toHaveBeenCalled()
    f.fire('tapped', { from: 'Friend_1-a' })
    f.fire('tapped', { from: 'x'.repeat(64) })
    expect(fn.mock.calls).toEqual([['Friend_1-a'], ['x'.repeat(64)]])
  })

  it('a removed listener hears nothing, and a tap meanwhile waits for the next one', async () => {
    const f = fakePlugin()
    const first = vi.fn()
    const off = f.push.onTapped(first)
    off()
    await settle()
    f.fire('tapped', { from: 'ana' })
    expect(first).not.toHaveBeenCalled()
    const second = vi.fn()
    f.push.onTapped(second)
    expect(second.mock.calls).toEqual([['ana']])
    const third = vi.fn()
    f.push.onTapped(third)
    expect(third).not.toHaveBeenCalled()
  })

  it('a listener that throws does not stop the others', async () => {
    const f = fakePlugin()
    f.push.onTapped(() => {
      throw new Error('bug')
    })
    const fn = vi.fn()
    f.push.onTapped(fn)
    await settle()
    f.fire('tapped', { from: 'ana' })
    expect(fn).toHaveBeenCalledWith('ana')
  })

  it('onChanged passes complete subscriptions only, until removed', async () => {
    const f = fakePlugin()
    const fn = vi.fn()
    const off = f.push.onChanged(fn)
    await settle()
    f.fire('changed', { endpoint: WIRE.endpoint })
    expect(fn).not.toHaveBeenCalled()
    f.fire('changed', WIRE)
    expect(fn.mock.calls).toEqual([[TARGET]])
    off()
    f.fire('changed', WIRE)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('a plugin that never loads reads as unsupported', async () => {
    const push = createNativePush(Promise.reject(new Error('no plugin')))
    await expect(push.status()).resolves.toBe('unsupported')
    await expect(push.enable(async () => 'k')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(push.disable()).resolves.toBeNull()
    expect(() => push.clear('ana')).not.toThrow()
    expect(() => push.onTapped(() => undefined)()).not.toThrow()
    await settle()
  })
})

describe('the Android platform', () => {
  it('reaches push through the NocturnePush plugin', async () => {
    const getState = vi.fn(async () => ({ state: 'off' }))
    const registerPlugin = vi.fn(() => ({ getState }))
    vi.doMock('@capacitor/core', () => ({ registerPlugin }))
    ;(globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' }
    vi.resetModules()
    const { platform } = await import('@/platform')
    await expect(platform.push?.status()).resolves.toBe('off')
    expect(registerPlugin).toHaveBeenCalledWith('NocturnePush')
  })
})
