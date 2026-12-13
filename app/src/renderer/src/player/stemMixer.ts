import { clamp01 } from '../lib/stems'
import type { StemName } from '../api/types'

/**
 * Stem mixer: one `<audio>` element per stem, routed through Web Audio (per-stem gain -> `output.node`, i.e.
 * the engine's master gain, so volume, equalizer and visualizer keep working).
 *
 * The normal player keeps running as the CLOCK (seek, pause, next track, remote control and media session all
 * work unchanged); the mixer silences it and slaves the stem elements to `host.currentTime()`:
 * start/seek/pause are mirrored immediately, and a drift loop (every `tickMs`) trims `playbackRate`
 * (+-3 %) for small offsets and re-seeks beyond `hardDriftS`. Result: stems stay within a few ms of each other.
 */
export interface MixerHost {
  /** Master clock position in seconds. */
  currentTime(): number
  /** True while the master clock is playing. */
  isPlaying(): boolean
  /** Where the mixed signal joins the graph; null when Web Audio is unavailable. */
  output(): { ctx: AudioContext; node: AudioNode } | null
  /** Silence / restore the normal playback signal (the clock keeps running). */
  muteMain(muted: boolean): void
}

export interface MixerOptions {
  createAudio?: () => HTMLAudioElement
  tickMs?: number
  /** Beyond this offset (s) a stem is re-seeked instead of nudged. */
  hardDriftS?: number
  /** Below this offset (s) no correction is made. */
  deadbandS?: number
  /** Give up waiting for all stems to buffer after this long (ms) and start anyway. */
  readyTimeoutMs?: number
}

interface Channel {
  name: StemName
  el: HTMLAudioElement
  source: MediaElementAudioSourceNode
  gain: GainNode
  ready: boolean
}

export type MixerGains = Partial<Record<StemName, number>>

export class StemMixer {
  private channels: Channel[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private muted = false
  private disposed = false
  private readonly createAudio: () => HTMLAudioElement
  private readonly tickMs: number
  private readonly hardDrift: number
  private readonly deadband: number
  private readonly readyTimeout: number

  constructor(private readonly host: MixerHost, opts: MixerOptions = {}) {
    this.createAudio = opts.createAudio ?? (() => new Audio())
    this.tickMs = opts.tickMs ?? 200
    this.hardDrift = opts.hardDriftS ?? 0.12
    this.deadband = opts.deadbandS ?? 0.012
    this.readyTimeout = opts.readyTimeoutMs ?? 15000
  }

  get active(): boolean {
    return this.channels.length > 0 && !this.disposed
  }

  get names(): StemName[] {
    return this.channels.map((c) => c.name)
  }

  /**
   * Loads the given stems and starts mixing. Resolves false when Web Audio is unavailable (nothing changed).
   * `gains` are the already-resolved per-stem gains (fader x mute/solo).
   */
  async start(urls: Partial<Record<StemName, string>>, gains: MixerGains): Promise<boolean> {
    const out = this.host.output()
    if (!out) return false
    const { ctx, node } = out
    const entries = (Object.entries(urls) as [StemName, string][]).filter(([, u]) => Boolean(u))
    if (entries.length === 0) return false
    this.disposed = false
    const t0 = this.host.currentTime()
    for (const [name, url] of entries) {
      const el = this.createAudio()
      el.crossOrigin = 'anonymous'
      el.preload = 'auto'
      el.src = url
      const source = ctx.createMediaElementSource(el)
      const gain = ctx.createGain()
      gain.gain.value = clamp01(gains[name] ?? 1)
      source.connect(gain)
      gain.connect(node)
      const ch: Channel = { name, el, source, gain, ready: false }
      const onReady = (): void => {
        ch.ready = true
      }
      el.addEventListener('canplay', onReady, { once: true })
      el.addEventListener('canplaythrough', onReady, { once: true })
      try {
        el.currentTime = t0
      } catch {
        /* metadata not loaded yet: the sync loop seeks later */
      }
      this.channels.push(ch)
      el.load?.()
    }
    await this.whenReady()
    if (this.disposed) return false
    // Only now silence the normal signal: no gap while the stems buffer.
    this.host.muteMain(true)
    this.muted = true
    this.tick()
    this.timer = setInterval(() => this.tick(), this.tickMs)
    return true
  }

  private whenReady(): Promise<void> {
    return new Promise((resolve) => {
      const started = Date.now()
      const check = (): void => {
        if (this.disposed || this.channels.every((c) => c.ready || c.el.readyState >= 3) || Date.now() - started > this.readyTimeout) {
          resolve()
          return
        }
        setTimeout(check, 50)
      }
      check()
    })
  }

  /** Per-stem gain (already combined with mute / solo). Ramped to avoid zipper noise. */
  setGains(gains: MixerGains): void {
    for (const c of this.channels) {
      const g = gains[c.name]
      if (g === undefined) continue
      const param = c.gain.gain
      const ctxTime = (c.gain as unknown as { context?: { currentTime: number } }).context?.currentTime
      if (typeof param.setTargetAtTime === 'function' && ctxTime !== undefined) param.setTargetAtTime(clamp01(g), ctxTime, 0.01)
      else param.value = clamp01(g)
    }
  }

  /** One drift-correction / transport-mirroring pass (also called by the interval). */
  tick(): void {
    if (this.disposed) return
    const t = this.host.currentTime()
    const playing = this.host.isPlaying()
    for (const c of this.channels) {
      const el = c.el
      const dur = el.duration
      const target = Number.isFinite(dur) && dur > 0 ? Math.min(t, dur - 0.05) : t
      if (!playing) {
        if (!el.paused) el.pause()
        if (Math.abs(el.currentTime - target) > this.deadband * 3) safeSeek(el, target)
        if (el.playbackRate !== 1) el.playbackRate = 1
        continue
      }
      const drift = el.currentTime - target
      if (Math.abs(drift) > this.hardDrift) {
        safeSeek(el, target)
        el.playbackRate = 1
      } else if (Math.abs(drift) > this.deadband) {
        // ahead (drift > 0): slow down, behind: speed up
        el.playbackRate = 1 - Math.max(-0.03, Math.min(0.03, drift * 0.5))
      } else if (el.playbackRate !== 1) {
        el.playbackRate = 1
      }
      if (el.paused) void el.play().catch(() => undefined)
    }
  }

  /** The clock jumped (seek / next track): re-align immediately instead of waiting for the next tick. */
  resync(): void {
    this.tick()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const wasActive = this.channels.length > 0
    for (const c of this.channels) {
      c.el.pause()
      c.el.removeAttribute('src')
      try {
        c.el.load?.()
      } catch {
        /* jsdom */
      }
      c.source.disconnect()
      c.gain.disconnect()
    }
    this.channels = []
    this.disposed = true
    if (this.muted || wasActive) this.host.muteMain(false)
    this.muted = false
  }
}

function safeSeek(el: HTMLAudioElement, t: number): void {
  try {
    el.currentTime = Math.max(0, t)
  } catch {
    /* not seekable yet */
  }
}

