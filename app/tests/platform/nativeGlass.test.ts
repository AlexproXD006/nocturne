import { describe, expect, it, vi } from 'vitest'
import { registerPlugin } from '@capacitor/core'
import { createNativeGlass, type GlassEvents, type GlassState, type NocturneGlassPlugin } from '@/platform/nativeGlass'

const state: GlassState = { visible: true, dark: true, accent: [1, 2, 3], tabs: [], selected: -1, player: null }

function fake(over: Partial<NocturneGlassPlugin> = {}) {
  const listeners: Record<string, (e: unknown) => void> = {}
  const sent: GlassState[] = []
  const addListener = vi.fn(async (event: string, fn: (e: never) => void) => {
    listeners[event] = fn as (e: unknown) => void
    return { remove: vi.fn(async () => undefined) }
  })
  const plugin: NocturneGlassPlugin = {
    available: async () => ({ available: true }),
    update: async (s) => void sent.push(s),
    addListener: addListener as NocturneGlassPlugin['addListener'],
    ...over
  }
  return { plugin, listeners, sent, addListener }
}

const events = (): GlassEvents => ({ onTab: vi.fn(), onPlayer: vi.fn(), onHeight: vi.fn() })

describe('native glass bars', () => {
  it('is null where the system has no Liquid Glass, and listens to nothing', async () => {
    const { plugin, addListener } = fake({ available: async () => ({ available: false }) })
    expect(await createNativeGlass(Promise.resolve({ plugin })).connect(events())).toBeNull()
    expect(addListener).not.toHaveBeenCalled()
  })

  it('is null when the plugin cannot be loaded', async () => {
    const box = Promise.reject<{ plugin: NocturneGlassPlugin }>(new Error('not loaded'))
    expect(await createNativeGlass(box).connect(events())).toBeNull()
  })

  it.each([
    ['available', { available: () => Promise.reject(new Error('unimplemented')) }],
    ['addListener', { addListener: (() => Promise.reject(new Error('unimplemented'))) as NocturneGlassPlugin['addListener'] }]
  ])('is null when %s of the plugin fails', async (_name, over) => {
    const { plugin } = fake(over)
    expect(await createNativeGlass(Promise.resolve({ plugin })).connect(events())).toBeNull()
  })

  it('hands each event of the plugin to its function', async () => {
    const { plugin, listeners } = fake()
    const on = events()
    await createNativeGlass(Promise.resolve({ plugin })).connect(on)
    listeners['tab']!({ index: 2 })
    listeners['player']!({ action: 'next' })
    listeners['height']!({ height: 134 })
    expect(on.onTab).toHaveBeenCalledExactlyOnceWith(2)
    expect(on.onPlayer).toHaveBeenCalledExactlyOnceWith('next')
    expect(on.onHeight).toHaveBeenCalledExactlyOnceWith(134)
  })

  it('sends the state to the plugin', async () => {
    const { plugin, sent } = fake()
    const send = await createNativeGlass(Promise.resolve({ plugin })).connect(events())
    send!(state)
    expect(sent).toEqual([state])
  })

  it('a rejected update goes nowhere', async () => {
    // A plain function: vi.fn would handle the rejection itself and hide a missing catch.
    let calls = 0
    const { plugin } = fake({ update: () => (calls++, Promise.reject(new Error('gone'))) })
    const send = await createNativeGlass(Promise.resolve({ plugin })).connect(events())
    expect(send!(state)).toBeUndefined()
    // An unhandled rejection surfaces after the microtasks, and fails the run.
    await new Promise((done) => setTimeout(done, 0))
    expect(calls).toBe(1)
  })

  it('listens once per page, and only the latest to connect hears it', async () => {
    const { plugin, listeners, addListener } = fake()
    const glass = createNativeGlass(Promise.resolve({ plugin }))
    const [before, after] = [events(), events()]
    await glass.connect(before)
    await glass.connect(after)
    expect(addListener).toHaveBeenCalledTimes(3)
    listeners['tab']!({ index: 1 })
    expect(before.onTab).not.toHaveBeenCalled()
    expect(after.onTab).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('asks the plugin as soon as the page loads, before anyone connects', async () => {
    const available = vi.fn(async () => ({ available: true }))
    createNativeGlass(Promise.resolve({ plugin: fake({ available }).plugin }))
    await new Promise((done) => setTimeout(done, 0))
    expect(available).toHaveBeenCalledOnce()
  })

  // A plugin of Capacitor answers to any name, "then" too: a promise must never carry it bare.
  it('works with the plugin as Capacitor makes it', async () => {
    const plugin = registerPlugin<NocturneGlassPlugin>('NocturneGlass', { web: fake().plugin })
    expect(await createNativeGlass(Promise.resolve({ plugin })).connect(events())).toBeTypeOf('function')
  })
})
