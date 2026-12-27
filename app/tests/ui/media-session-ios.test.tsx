import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useMediaSession } from '@/hooks/useMediaSession'

const h = vi.hoisted(() => ({ next: vi.fn(async () => undefined), previous: vi.fn(async () => undefined), ios: { on: false } }))
vi.mock('@/lib/ios', () => ({ onIos: () => h.ios.on }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return {
    api: {},
    sendLike: vi.fn(),
    platform: { nativePlayer: null, nativeNowPlaying: null },
    usePlayer: create(() => ({
      queue: { items: [], order: [], index: -1, context: null, shuffle: false, repeat: 'off' },
      status: 'idle', position: 0, duration: 0, next: h.next, previous: h.previous
    }))
  }
})

const handlers = new Map<string, (() => void) | null>()
beforeEach(() => {
  handlers.clear()
  Object.defineProperty(navigator, 'mediaSession', {
    value: { setActionHandler: (a: string, fn: (() => void) | null) => handlers.set(a, fn), setPositionState: vi.fn(), metadata: null, playbackState: 'none' },
    configurable: true
  })
})
afterEach(() => void Reflect.deleteProperty(navigator, 'mediaSession'))

describe('controls of the lock screen', () => {
  it('on iOS offer the next and previous song, not ±10 s in their place', () => {
    h.ios.on = true
    renderHook(() => useMediaSession())
    expect(handlers.has('seekforward')).toBe(false)
    expect(handlers.has('seekbackward')).toBe(false)
    handlers.get('nexttrack')!()
    handlers.get('previoustrack')!()
    expect(h.next).toHaveBeenCalledOnce()
    expect(h.previous).toHaveBeenCalledOnce()
  })

  it('elsewhere offer both', () => {
    h.ios.on = false
    renderHook(() => useMediaSession())
    expect([...handlers.keys()]).toEqual(expect.arrayContaining(['nexttrack', 'previoustrack', 'seekforward', 'seekbackward']))
  })
})
