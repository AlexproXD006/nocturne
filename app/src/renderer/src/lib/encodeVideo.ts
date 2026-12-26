/**
 * Turns a canvas into raw video with the device's own encoder (WebCodecs), as fast as it goes rather than in real
 * time. H.264 as is; where it cannot be made (Chromium on some Linux) VP8, which the server converts.
 */
export type VideoCodec = 'h264' | 'vp8'

export interface EncodedVideo {
  blob: Blob
  codec: VideoCodec
}

export interface EncodeOptions {
  width: number
  height: number
  fps: number
  seconds: number
  draw: (ctx: CanvasRenderingContext2D, t: number) => void
  onProgress?: (done: number) => void
  signal?: AbortSignal
}

const BITRATE = 7_000_000
const QUEUE = 6
const CANDIDATES: Array<{ codec: string; kind: VideoCodec }> = [
  { codec: 'avc1.640028', kind: 'h264' },
  { codec: 'avc1.4d0028', kind: 'h264' },
  { codec: 'avc1.42e028', kind: 'h264' },
  { codec: 'vp8', kind: 'vp8' }
]

export const canEncodeVideo = (): boolean => typeof VideoEncoder === 'function' && typeof VideoFrame === 'function'

async function pickConfig(width: number, height: number, framerate: number): Promise<{ config: VideoEncoderConfig; kind: VideoCodec }> {
  for (const { codec, kind } of CANDIDATES) {
    const config: VideoEncoderConfig = {
      codec, width, height, framerate, bitrate: BITRATE, latencyMode: 'quality', ...(kind === 'h264' ? { avc: { format: 'annexb' } } : {})
    }
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported) return { config, kind }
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

export async function encodeVideo({ width, height, fps, seconds, draw, onProgress, signal }: EncodeOptions): Promise<EncodedVideo> {
  const { config, kind } = await pickConfig(width, height, fps)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('No canvas')
  const frames: Array<Uint8Array<ArrayBuffer>> = []
  let failure: unknown = null
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength)
      chunk.copyTo(bytes)
      frames.push(bytes)
    },
    error: (e) => {
      failure = e
    }
  })
  const check = (): void => {
    signal?.throwIfAborted()
    if (failure) throw failure
  }
  try {
    encoder.configure(config)
    const total = Math.round(seconds * fps)
    for (let i = 0; i < total; i++) {
      draw(ctx, i / fps)
      const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) })
      encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 })
      frame.close()
      await breathe()
      while (encoder.encodeQueueSize > QUEUE && !failure && !signal?.aborted) await breathe()
      check()
      onProgress?.((i + 1) / total)
    }
    await encoder.flush()
    check()
    if (frames.length !== total) throw new Error('Frames missing')
  } finally {
    if (encoder.state !== 'closed') encoder.close()
  }
  return { blob: new Blob(kind === 'vp8' ? ivf(frames, width, height, fps) : frames, { type: 'application/octet-stream' }), codec: kind }
}
