/**
 * Turns a canvas into raw video with the device's own encoder (WebCodecs), as fast as it goes rather than in real
 * time. H.264 as is; where it cannot be made (Chromium on some Linux) VP8, which the server converts.
 */
export type VideoCodec = 'h264' | 'vp8'

export interface EncodedVideo {
  blob: Blob
  codec: VideoCodec
  /** What it was made at: less than asked for where the device cannot keep up. */
  fps: number
}

export interface EncodeOptions {
  width: number
  height: number
  fps: number
  seconds: number
  /** How many encoders share the work, for a computer with cores to spare. One if it is not given. `draw` must depend on `t` alone. */
  parts?: number
  draw: (ctx: CanvasRenderingContext2D, t: number) => void
  onProgress?: (done: number) => void
  signal?: AbortSignal
}

const SAFE_FPS = 30
/** The server takes 80 MB: a long clip gets fewer bits a second, with room for an encoder that goes over. */
const MAX_BITS = 64 * 1024 * 1024 * 8
const QUEUE = 6
/** High, main and baseline H.264. Level 4.0 ends at 30 frames a second in full HD; 4.2 goes over 60. */
const H264 = ['avc1.6400', 'avc1.4d00', 'avc1.42e0']

interface Plan {
  config: VideoEncoderConfig
  kind: VideoCodec
  fps: number
}

export const canEncodeVideo = (): boolean => typeof VideoEncoder === 'function' && typeof VideoFrame === 'function'

/** H.264 at the speed asked for, then at a slower one, then VP8, which the server has to convert. */
async function pickPlan(width: number, height: number, fps: number, seconds: number): Promise<Plan> {
  const h264 = (rate: number): Array<{ codec: string; kind: VideoCodec; rate: number }> =>
    H264.map((profile) => ({ codec: profile + (rate > SAFE_FPS ? '2a' : '28'), kind: 'h264', rate }))
  const candidates = [...h264(fps), ...(fps > SAFE_FPS ? h264(SAFE_FPS) : []), { codec: 'vp8', kind: 'vp8' as const, rate: fps }]
  for (const { codec, kind, rate } of candidates) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      framerate: rate,
      bitrate: Math.floor(Math.min(rate > SAFE_FPS ? 10_000_000 : 7_000_000, MAX_BITS / seconds)),
      latencyMode: 'quality',
      ...(kind === 'h264' ? { avc: { format: 'annexb' } } : {})
    }
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported) return { config, kind, fps: rate }
    } catch {
      /* unknown codec string: the next one */
    }
  }
  throw new Error('No video encoder')
}

/** Raw VP8 frames need a container that says where each one ends. */
export function ivf(frames: readonly Uint8Array[], width: number, height: number, fps: number): Array<Uint8Array<ArrayBuffer>> {
  const head = new Uint8Array(32)
  const v = new DataView(head.buffer)
  head.set([0x44, 0x4b, 0x49, 0x46]) // DKIF
  v.setUint16(6, 32, true)
  head.set([0x56, 0x50, 0x38, 0x30], 8) // VP80
  v.setUint16(12, width, true)
  v.setUint16(14, height, true)
  v.setUint32(16, fps, true)
  v.setUint32(20, 1, true)
  v.setUint32(24, frames.length, true)
  return [head, ...frames.flatMap((f, i) => {
    const h = new Uint8Array(12)
    const hv = new DataView(h.buffer)
    hv.setUint32(0, f.byteLength, true)
    hv.setUint32(4, i, true)
    return [h, f as Uint8Array<ArrayBuffer>]
  })]
}

/** Lets the page and the encoder work. Not a timer: those slow down to one a second in a hidden tab. */
function breathe(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      port1.close()
      resolve()
    }
    port2.postMessage(null)
  })
}

/** Some devices accept a speed that their encoder then cannot do: those get the video at the safe one. */
export async function encodeVideo(options: EncodeOptions): Promise<EncodedVideo> {
  const { width, height, fps, seconds, signal } = options
  const plan = await pickPlan(width, height, fps, seconds)
  try {
    return await encodeWith(plan, options)
  } catch (err) {
    if (signal?.aborted || plan.fps <= SAFE_FPS) throw err
    return encodeWith(await pickPlan(width, height, SAFE_FPS, seconds), options)
  }
}

async function encodeWith({ config, kind, fps }: Plan, options: EncodeOptions): Promise<EncodedVideo> {
  const { width, height, seconds, onProgress, signal } = options
  const total = Math.round(seconds * fps)
  // Only H.264 can be cut: each part starts with a whole picture, and they are joined one after another.
  const count = kind === 'h264' ? Math.max(1, Math.min(options.parts ?? 1, total)) : 1
  const cuts = Array.from({ length: count + 1 }, (_, n) => Math.round((total * n) / count))
  let done = 0
  let failure: unknown = null
  const run: PartRun = {
    check: () => {
      signal?.throwIfAborted()
      if (failure) throw failure
    },
    stopped: () => !!failure || !!signal?.aborted,
    fail: (err) => (failure ??= err),
    drawn: () => onProgress?.(++done / total)
  }
  // Every part has let go of its encoder before this ends, also when one of them breaks.
  const parts = await Promise.all(cuts.slice(1).map((to, n) => encodePart(config, options, fps, cuts[n]!, to, run).catch((err: unknown) => {
    run.fail(err)
    return []
  })))
  run.check()
  const frames = parts.flat()
  return { blob: new Blob(kind === 'vp8' ? ivf(frames, width, height, fps) : frames, { type: 'application/octet-stream' }), codec: kind, fps }
}

/** What the parts of a video share: when one breaks, the others stop. */
interface PartRun {
  check: () => void
  stopped: () => boolean
  fail: (err: unknown) => void
  drawn: () => void
}

/** The frames from `from` to `to`, with an encoder and a canvas of their own. */
async function encodePart(
  config: VideoEncoderConfig,
  { width, height, draw }: EncodeOptions,
  fps: number,
  from: number,
  to: number,
  { check, stopped, fail, drawn }: PartRun
): Promise<Array<Uint8Array<ArrayBuffer>>> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('No canvas')
  const frames: Array<Uint8Array<ArrayBuffer>> = []
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength)
      chunk.copyTo(bytes)
      frames.push(bytes)
    },
    error: fail
  })
  try {
    encoder.configure(config)
    for (let i = from; i < to; i++) {
      draw(ctx, i / fps)
      const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) })
      encoder.encode(frame, { keyFrame: (i - from) % (fps * 2) === 0 })
      frame.close()
      await breathe()
      while (encoder.encodeQueueSize > QUEUE && !stopped()) await breathe()
      check()
      drawn()
    }
    await encoder.flush()
    check()
    if (frames.length !== to - from) throw new Error('Frames missing')
  } finally {
    if (encoder.state !== 'closed') encoder.close()
  }
  return frames
}
