import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'

/** The same stretch of time on a 60 Hz and on a 240 Hz screen has to look the same. */

const h = vi.hoisted(() => ({ position: 0 }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return {
    playback: { seek: vi.fn() },
    platform: { kind: 'web' },
    getEngine: () => ({ reactive: false, frequencyBinCount: 1024, sampleRate: 44100, getFrequencyData: () => false, currentTime: h.position }),
    getNativeClock: () => null,
    usePlayer: create(() => ({ status: 'playing', position: 0 })),
    useConnect: create(() => ({ remote: null }))
  }
})
vi.mock('@/hooks/useNowPlaying', () => ({
  useNowStatus: () => 'playing',
  useNowDuration: () => 200,
  useNowPositionTick: () => 0,
  useHasNowPlaying: () => true,
  useIsRemote: () => false,
  useNowRepeat: () => 'off',
  useNowShuffle: () => false,
  useNowVolume: () => 1
}))

import { SeekBar } from '@/components/controls'
import { Visualizer } from '@/components/Visualizer'
import { toHalfPixel } from '@/lib/paint'
import { decodePulse, setPulseMap } from '@/player/pulse'

let queue: FrameRequestCallback[] = []
let now = 0
let drawn: { clears: number; arcs: number[][] }

beforeEach(() => {
  queue = []
  now = 0
  h.position = 0
  drawn = { clears: 0, arcs: [] }
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((f) => queue.push(f))
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    disconnect(): void {}
  })
  const gradient = { addColorStop: () => undefined }
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (own, key: string) =>
      key in own
        ? own[key]
        : (...args: number[]) => {
            if (key === 'clearRect') [drawn.clears, drawn.arcs] = [drawn.clears + 1, []]
            if (key === 'arc') drawn.arcs.push(args.slice(0, 3))
            return gradient
          }
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setPulseMap(null)
})

/** Runs the frames a screen of `fps` would draw in `seconds`, with the song moving along. */
function play(fps: number, seconds: number, after?: () => void): void {
  for (let i = 1; i <= fps * seconds; i++) {
    now = (i * 1000) / fps
    h.position = now / 1000
    for (const f of queue.splice(0)) f(now)
    after?.()
  }
}

describe('SeekBar', () => {
  function run(fps: number): { fills: number; texts: number; fill: string; time: string } {
    queue = []
    now = h.position = 0
    const view = render(<SeekBar />)
    const input = view.container.querySelector('input')!
    const elapsed = view.container.querySelector('span')!
    Object.defineProperty(input, 'clientWidth', { value: 400 })
    const fills = new Set<string>()
    const texts = new MutationObserver(() => undefined)
    texts.observe(elapsed, { childList: true })
    let written = 0
    play(fps, 4, () => {
      fills.add(input.style.getPropertyValue('--fill'))
      written += texts.takeRecords().length
    })
    const out = { fills: fills.size, texts: written, fill: input.style.getPropertyValue('--fill'), time: elapsed.textContent! }
    view.unmount()
    return out
  }

  it('changes the DOM as often at 240 Hz as at 60 Hz: only when it shows', () => {
    const slow = run(60)
    const fast = run(240)
    expect(fast).toEqual(slow)
    // 4 s of 200 s on 400 px are 8 px: sixteen half pixels.
    expect(fast.fills).toBeLessThanOrEqual(17)
    expect(fast.texts).toBe(4)
    expect(fast.fill).toBe('2%')
  })

  it('leaves the value as it is while the bar has no width to measure', () => {
    expect(toHalfPixel(0.1234, 0)).toBe(0.1234)
    expect(toHalfPixel(0.1234, 100)).toBe(0.125)
  })
})

describe('Visualizer', () => {
  const accent = { r: 200, g: 100, b: 50 }

  it('moves the beat particles by time, not by frames', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    setPulseMap(decodePulse('t', { bpm: 60, beats: [95], hz: 10, bass: btoa('\xff'.repeat(40)), wave: '' }))
    const run = (fps: number): number[][] => {
      queue = []
      now = h.position = 0
      const view = render(<Visualizer accent={accent} style="spectrum" reduced={false} />)
      play(fps, 0.8)
      const arcs = drawn.arcs
      view.unmount()
      return arcs
    }
    const slow = run(60)
    const fast = run(240)
    expect(slow.length).toBeGreaterThan(0)
    expect(fast).toHaveLength(slow.length)
    // The beat is caught up to a sixtieth of a second apart, which is a few pixels of travel.
    for (const [i, [x, y]] of slow.entries()) {
      expect(Math.abs(fast[i]![0]! - x!)).toBeLessThan(3)
      expect(Math.abs(fast[i]![1]! - y!)).toBeLessThan(3)
    }
  })

  it('paints a still picture, without a loop, with reduced motion', () => {
    const view = render(<Visualizer accent={accent} style="aurora" reduced />)
    expect(window.requestAnimationFrame).not.toHaveBeenCalled()
    const before = drawn.clears
    expect(before).toBeGreaterThan(0)
    act(() => view.rerender(<Visualizer accent={{ r: 0, g: 0, b: 255 }} style="aurora" reduced />))
    expect(drawn.clears).toBeGreaterThan(before)
  })
})
