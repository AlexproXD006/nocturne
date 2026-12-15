import { describe, expect, it, vi } from 'vitest'
import { createDesktopSelfUpdate, fraction } from '@/platform/selfUpdate'
import type { UpdateProgress } from '../../src/shared/ipc'

describe('selfUpdate adapters', () => {
  it('turns bytes into a 0..1 fraction (null when the size is unknown)', () => {
    expect(fraction(50, 200)).toBe(0.25)
    expect(fraction(500, 200)).toBe(1)
    expect(fraction(10, 0)).toBeNull()
  })

  it('desktop: forwards progress while downloading and unsubscribes afterwards', async () => {
    let listener: ((p: UpdateProgress) => void) | null = null
    const off = vi.fn()
    const bridge = {
      supported: vi.fn(async () => true),
      download: vi.fn(async () => {
        listener?.({ received: 3, total: 4 })
      }),
      install: vi.fn(async () => undefined),
      onProgress: vi.fn((l: (p: UpdateProgress) => void) => {
        listener = l
        return off
      })
    }
    const su = createDesktopSelfUpdate(bridge)
    const seen: Array<number | null> = []
    await su.download({ url: 'https://x/a', sha256: 'a'.repeat(64), version: '1.0.0' }, (f) => seen.push(f))
    expect(seen).toEqual([0.75])
    expect(off).toHaveBeenCalled()
    expect(await su.install()).toBe('started')
    bridge.supported.mockRejectedValueOnce(new Error('old main'))
    expect(await su.supported()).toBe(false)
  })
})
