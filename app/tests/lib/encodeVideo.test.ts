import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canEncodeVideo, encodeVideo, ivf } from '@/lib/encodeVideo'

const state = { supported: ['avc1.640028'], fail: false, config: null as VideoEncoderConfig | null, stamps: [] as number[], keys: [] as number[], open: 0, closed: 0 }

class FakeFrame {
  timestamp: number
  constructor(_c: unknown, init: { timestamp: number }) {
    this.timestamp = init.timestamp
    state.open++
  }
  close(): void {
    state.open--
  }
}
class FakeEncoder {
  static isConfigSupported = async (c: VideoEncoderConfig) => ({ supported: state.supported.includes(c.codec) })
  state = 'unconfigured'
  encodeQueueSize = 0
  constructor(private init: { output: (c: unknown) => void; error: (e: Error) => void }) {}
  configure(c: VideoEncoderConfig): void {
    state.config = c
    this.state = 'configured'
  }
  encode(f: FakeFrame, o?: { keyFrame?: boolean }): void {
    if (o?.keyFrame) state.keys.push(f.timestamp)
    state.stamps.push(f.timestamp)
    if (state.fail && state.stamps.length === 3) this.init.error(new Error('gone'))
    else this.init.output({ byteLength: 2, copyTo: (b: Uint8Array) => b.set([7, state.stamps.length]) })
  }
  async flush(): Promise<void> {}
  close(): void {
    this.state = 'closed'
    state.closed++
  }
}

const opts = { width: 108, height: 192, fps: 10, seconds: 1 }
beforeEach(() => {
  Object.assign(state, { supported: ['avc1.640028'], fail: false, config: null, stamps: [], keys: [], open: 0, closed: 0 })
  vi.stubGlobal('VideoEncoder', FakeEncoder)
  vi.stubGlobal('VideoFrame', FakeFrame)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('encodeVideo', () => {
  it('draws every frame at its time and joins the H.264 as it comes', async () => {
    const times: number[] = []
    const progress = vi.fn()
    const r = await encodeVideo({ ...opts, draw: (_c, t) => times.push(t), onProgress: progress })
    expect(times).toHaveLength(10)
    expect(times[9]).toBeCloseTo(0.9)
    expect(state.stamps[1]).toBe(100_000)
    expect(r.codec).toBe('h264')
    expect(r.blob.size).toBe(20)
    expect(state.config).toMatchObject({ avc: { format: 'annexb' }, width: 108 })
    expect(progress).toHaveBeenLastCalledWith(1)
    expect([state.open, state.closed]).toEqual([0, 1])
  })

  it('makes VP8 in IVF when there is no H.264, and says so when there is nothing', async () => {
    state.supported = ['vp8']
    const r = await encodeVideo({ ...opts, draw: () => undefined })
    expect(r.codec).toBe('vp8')
    expect(r.blob.size).toBe(32 + 10 * (12 + 2))
    state.supported = []
    await expect(encodeVideo({ ...opts, draw: () => undefined })).rejects.toThrow('No video encoder')
  })

  it('shares H.264 among several encoders and joins the parts in order', async () => {
    const times: number[] = []
    const progress = vi.fn()
    const r = await encodeVideo({ ...opts, parts: 2, draw: (_c, t) => times.push(t), onProgress: progress })
    expect([...times].sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, i) => i / 10))
    expect(r.blob.size).toBe(20)
    expect(state.keys.sort((a, b) => a - b)).toEqual([0, 500_000])
    const order = [...new Uint8Array(await r.blob.arrayBuffer())].filter((_, i) => i % 2 === 1)
    expect(order.map((n) => state.stamps[n - 1])).toEqual(Array.from({ length: 10 }, (_, i) => i * 100_000))
    expect(progress).toHaveBeenLastCalledWith(1)
    expect([state.open, state.closed]).toEqual([0, 2])
  })

  it('stops every part when one breaks, and does not cut VP8', async () => {
    state.fail = true
    await expect(encodeVideo({ ...opts, parts: 2, draw: () => undefined })).rejects.toThrow('gone')
    expect(state.stamps.length).toBeLessThan(6)
    expect([state.open, state.closed]).toEqual([0, 2])
    Object.assign(state, { fail: false, supported: ['vp8'], closed: 0 })
    await encodeVideo({ ...opts, parts: 2, draw: () => undefined })
    expect(state.closed).toBe(1)
  })

  it('stops when it is cancelled and when the encoder breaks, and always closes it', async () => {
    const ctl = new AbortController()
    await expect(encodeVideo({ ...opts, signal: ctl.signal, draw: (_c, t) => t > 0.2 && ctl.abort() })).rejects.toThrow()
    expect(state.stamps.length).toBeLessThan(6)
    state.stamps = []
    state.fail = true
    await expect(encodeVideo({ ...opts, draw: () => undefined })).rejects.toThrow('gone')
    expect([state.open, state.closed]).toEqual([0, 2])
  })

  it('makes 60 a second with the level that allows it, within what the server takes', async () => {
    state.supported = ['avc1.64002a', 'avc1.640028']
    const r = await encodeVideo({ ...opts, fps: 60, draw: () => undefined })
    expect([r.fps, state.stamps.length]).toEqual([60, 60])
    expect(state.config).toMatchObject({ codec: 'avc1.64002a', framerate: 60, bitrate: 10_000_000 })
    await encodeVideo({ ...opts, fps: 60, seconds: 60, draw: () => undefined })
    expect((state.config!.bitrate! * 60) / 8).toBeLessThanOrEqual(64 * 1024 * 1024)
  })

  it('makes 30 where 60 is not offered, or breaks half way', async () => {
    const r = await encodeVideo({ ...opts, fps: 60, draw: () => undefined })
    expect([r.fps, r.codec, state.stamps.length]).toEqual([30, 'h264', 30])
    Object.assign(state, { supported: ['avc1.64002a', 'avc1.640028'], stamps: [], fail: true, open: 0, closed: 0 })
    const again = await encodeVideo({ ...opts, fps: 60, draw: () => undefined })
    expect([again.fps, again.blob.size]).toEqual([30, 60])
    expect([state.open, state.closed]).toEqual([0, 2])
  })

  it('knows when the device cannot', () => {
    expect(canEncodeVideo()).toBe(true)
    vi.stubGlobal('VideoEncoder', undefined)
    expect(canEncodeVideo()).toBe(false)
  })
})

describe('ivf', () => {
  it('writes the header and the size and number of each frame', () => {
    const [head, f0, , f1] = ivf([new Uint8Array(3), new Uint8Array(5)], 1080, 1920, 30)
    const v = new DataView(head!.buffer)
    expect(new TextDecoder().decode(head!.slice(0, 4)) + new TextDecoder().decode(head!.slice(8, 12))).toBe('DKIFVP80')
    expect([v.getUint16(12, true), v.getUint16(14, true), v.getUint32(16, true), v.getUint32(24, true)]).toEqual([1080, 1920, 30, 2])
    expect([new DataView(f0!.buffer).getUint32(0, true), new DataView(f1!.buffer).getUint32(0, true), new DataView(f1!.buffer).getUint32(4, true)]).toEqual([3, 5, 1])
  })
})
