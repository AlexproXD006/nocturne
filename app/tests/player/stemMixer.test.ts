import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StemMixer, type MixerHost } from '@/player/stemMixer'
import { FakeAudio, FakeAudioContext } from '../helpers/fake-audio'

class MixAudio extends FakeAudio {
  override playbackRate = 1
  override duration = 200
  override readyState = 4
}

function setup(opts: { playing?: boolean; t?: number; web?: boolean } = {}) {
  const els: MixAudio[] = []
  const ctx = new FakeAudioContext()
  const node = { kind: 'master' }
  const clock = { t: opts.t ?? 12, playing: opts.playing ?? true, muted: [] as boolean[] }
  const host: MixerHost = {
    currentTime: () => clock.t,
    isPlaying: () => clock.playing,
    output: () => (opts.web === false ? null : { ctx: ctx as unknown as AudioContext, node: node as unknown as AudioNode }),
    muteMain: (m) => clock.muted.push(m)
  }
  const mixer = new StemMixer(host, {
    createAudio: () => {
      const e = new MixAudio()
      els.push(e)
      return e as unknown as HTMLAudioElement
    },
    tickMs: 200
  })
  return { mixer, els, ctx, clock, node }
}

const URLS = { vocals: 'u/v', drums: 'u/d', bass: 'u/b', other: 'u/o' }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  FakeAudioContext.reset()
})
afterEach(() => vi.useRealTimers())

describe('StemMixer', () => {
  it('creates one CORS element per stem, routed source -> gain -> master, and silences the main signal only after buffering', async () => {
    const { mixer, els, ctx, clock, node } = setup()
    const p = mixer.start(URLS, { vocals: 1, drums: 0.5, bass: 1, other: 0 })
    expect(clock.muted).toEqual([]) // not yet: stems are still buffering? readyState 4 resolves on next check
    await vi.advanceTimersByTimeAsync(10)
    expect(await p).toBe(true)
    expect(els).toHaveLength(4)
    expect(els.map((e) => e.src)).toEqual(['u/v', 'u/d', 'u/b', 'u/o'])
    for (const e of els) expect(e.crossOrigin).toBe('anonymous')
    expect(ctx.sources).toHaveLength(4)
    expect(ctx.gains.map((g) => g.gain.value)).toEqual([1, 0.5, 1, 0])
    for (const g of ctx.gains) expect(g.connect).toHaveBeenCalledWith(node)
    expect(clock.muted).toEqual([true])
    mixer.stop()
  })

  it('starts every stem at the clock position and plays them together', async () => {
    const { mixer, els } = setup({ t: 42.5 })
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    for (const e of els) {
      expect(e.currentTime).toBe(42.5)
      expect(e.playCalls).toBe(1)
      expect(e.paused).toBe(false)
    }
    mixer.stop()
  })

  it('mirrors pause and resume of the clock', async () => {
    const { mixer, els, clock } = setup()
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    clock.playing = false
    await vi.advanceTimersByTimeAsync(200)
    for (const e of els) expect(e.paused).toBe(true)
    clock.playing = true
    await vi.advanceTimersByTimeAsync(200)
    for (const e of els) expect(e.paused).toBe(false)
    mixer.stop()
  })

  it('re-seeks all stems after a seek of the clock (large drift) and resets the rate', async () => {
    const { mixer, els, clock } = setup()
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    clock.t = 90
    mixer.resync()
    for (const e of els) {
      expect(e.currentTime).toBe(90)
      expect(e.playbackRate).toBe(1)
    }
    mixer.stop()
  })

  it('nudges playbackRate for small drift: slows a stem that is ahead, speeds one that is behind, ignores tiny offsets', async () => {
    const { mixer, els, clock } = setup()
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    clock.t = 30
    els[0]!.currentTime = 30.06 // ahead
    els[1]!.currentTime = 29.95 // behind
    els[2]!.currentTime = 30.004 // inside the deadband
    els[3]!.currentTime = 30
    // Offsets are smoothed: a persistent drift is corrected within a few ticks.
    for (let i = 0; i < 4; i++) mixer.tick()
    expect(els[0]!.playbackRate).toBeLessThan(1)
    expect(els[1]!.playbackRate).toBeGreaterThan(1)
    expect(els[2]!.playbackRate).toBe(1)
    expect(els[0]!.currentTime).toBe(30.06) // nudged, not seeked
    for (const e of els) expect(Math.abs(e.playbackRate - 1)).toBeLessThanOrEqual(0.01 + 1e-9)
    mixer.stop()
  })

  it('corrects by resampling (pitch not preserved), never by time-stretching', async () => {
    const { mixer, els } = setup()
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    for (const e of els) expect((e as unknown as { preservesPitch?: boolean }).preservesPitch).toBe(false)
    mixer.stop()
  })

  it('ignores clock jitter: a one-tick jump of the clock does not seek or swing the rate', async () => {
    const { mixer, els, clock } = setup()
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    clock.t = 30
    for (const e of els) e.currentTime = 30
    mixer.tick()
    clock.t = 30.05 // the clock reports a 50 ms step, the stems are fine
    mixer.tick()
    for (const e of els) {
      expect(e.currentTime).toBe(30)
      expect(e.playbackRate).toBe(1)
    }
    mixer.stop()
  })

  it('automatic re-seeks are rate-limited; an explicit resync always re-aligns', async () => {
    const { mixer, els, clock } = setup()
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    clock.t = 50
    mixer.tick()
    expect(els[0]!.currentTime).toBe(50)
    clock.t = 60
    mixer.tick() // within the cooldown: no second automatic seek
    expect(els[0]!.currentTime).toBe(50)
    mixer.resync() // the user seeked
    expect(els[0]!.currentTime).toBe(60)
    mixer.stop()
  })

  it('setGains updates the per-stem gains only for the given stems', async () => {
    const { mixer, ctx } = setup()
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    mixer.setGains({ drums: 0.25, vocals: 0 })
    expect(ctx.gains.map((g) => g.gain.value)).toEqual([0, 0.25, 1, 1])
    mixer.stop()
  })

  it('stop() releases everything and restores the main signal', async () => {
    const { mixer, els, ctx, clock } = setup()
    const p = mixer.start(URLS, {})
    await vi.advanceTimersByTimeAsync(10)
    await p
    mixer.stop()
    expect(clock.muted).toEqual([true, false])
    for (const e of els) expect(e.paused).toBe(true)
    for (const g of ctx.gains) expect(g.disconnect).toHaveBeenCalled()
    expect(mixer.active).toBe(false)
    // the interval is gone: nothing plays again
    const calls = els.map((e) => e.playCalls)
    await vi.advanceTimersByTimeAsync(1000)
    expect(els.map((e) => e.playCalls)).toEqual(calls)
  })

  it('returns false without Web Audio and leaves the main signal alone', async () => {
    const { mixer, clock, els } = setup({ web: false })
    expect(await mixer.start(URLS, {})).toBe(false)
    expect(clock.muted).toEqual([])
    expect(els).toHaveLength(0)
  })

  it('a stop() while buffering aborts the start without muting the main signal', async () => {
    const { mixer, els, clock } = setup()
    const slow = new StemMixer(
      { currentTime: () => 1, isPlaying: () => true, output: () => ({ ctx: new FakeAudioContext() as unknown as AudioContext, node: {} as AudioNode }), muteMain: (m) => clock.muted.push(m) },
      {
        createAudio: () => {
          const e = new MixAudio()
          e.readyState = 0
          els.push(e)
          return e as unknown as HTMLAudioElement
        }
      }
    )
    const p = slow.start({ instrumental: 'u/i' }, {})
    await vi.advanceTimersByTimeAsync(200)
    slow.stop()
    await vi.advanceTimersByTimeAsync(200)
    expect(await p).toBe(false)
    expect(clock.muted.includes(true)).toBe(false)
  })

  it('starts anyway after the ready timeout', async () => {
    const { clock } = setup()
    const e = new MixAudio()
    e.readyState = 0
    const m = new StemMixer(
      { currentTime: () => 1, isPlaying: () => true, output: () => ({ ctx: new FakeAudioContext() as unknown as AudioContext, node: {} as AudioNode }), muteMain: (v) => clock.muted.push(v) },
      { createAudio: () => e as unknown as HTMLAudioElement, readyTimeoutMs: 1000 }
    )
    const p = m.start({ instrumental: 'u/i' }, {})
    await vi.advanceTimersByTimeAsync(1200)
    expect(await p).toBe(true)
    expect(clock.muted).toEqual([true])
    m.stop()
  })
})

describe('StemMixer with the 8-channel file', () => {
  it('uses one element and splits it into four stereo pairs with their own gain', async () => {
    const { mixer, els, ctx, node } = setup()
    const wires: [string, number, number][] = []
    const mergers: { id: string; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = []
    Object.assign(ctx, {
      createChannelSplitter: (n: number) => ({ n, connect: (to: { id: string }, out: number, input: number) => void wires.push([to.id, out, input]), disconnect: vi.fn() }),
      createChannelMerger: () => {
        const m = { id: `m${mergers.length}`, connect: vi.fn(), disconnect: vi.fn() }
        mergers.push(m)
        return m
      }
    })
    const p = mixer.start({ mix: 'u/mix' }, { vocals: 0, drums: 1, bass: 0.5, other: 1 })
    await vi.advanceTimersByTimeAsync(10)
    expect(await p).toBe(true)
    expect(els.map((e) => e.src)).toEqual(['u/mix'])
    expect(wires).toEqual([['m0', 0, 0], ['m0', 1, 1], ['m1', 2, 0], ['m1', 3, 1], ['m2', 4, 0], ['m2', 5, 1], ['m3', 6, 0], ['m3', 7, 1]])
    expect(ctx.gains.map((g) => g.gain.value)).toEqual([0, 1, 0.5, 1])
    mergers.forEach((m, i) => expect(m.connect).toHaveBeenCalledWith(ctx.gains[i]))
    for (const g of ctx.gains) expect(g.connect).toHaveBeenCalledWith(node)
    mixer.stop()
    for (const m of mergers) expect(m.disconnect).toHaveBeenCalled()
  })
})
