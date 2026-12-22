import { clamp01 } from '../lib/stems'
import type { StemName } from '../api/types'

/**
 * Stem mixer: one `<audio>` element per stem, or a single one playing the server's 8-channel file (`mix`: the
 * four stems as stereo pairs, which cannot drift apart), routed through Web Audio (per-stem gain -> `output.node`, i.e.
 * the engine's master gain, so volume, equalizer and visualizer keep working).
 *
 * The normal player keeps running as the CLOCK (seek, pause, next track, remote control and media session all
 * work unchanged); the mixer silences it and slaves the stem elements to `host.currentTime()`:
 * start/seek/pause are mirrored immediately, and a drift loop (every `tickMs`) trims `playbackRate`
 * (at most +-`maxRateDelta`, pitch NOT preserved: a tiny resample is inaudible, while the browser's pitch-preserving
 * time-stretch crackles) for offsets beyond the deadband, and re-seeks beyond `hardDriftS` (at most once per
 * `seekCooldownMs`). Offsets are smoothed over a few ticks, because clocks report time in steps (the Android
 * service position especially) and reacting to that jitter made the audio stutter.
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
  /** Largest playbackRate correction (0.01 = +-1 %). */
  maxRateDelta?: number
  /** Minimum time between two re-seeks of the same stem (ms). */
  seekCooldownMs?: number
}

/** `mix`: every stem in one file, in this channel order. */
export type MixerSource = StemName | 'mix'
export const MIX_ORDER = ['vocals', 'drums', 'bass', 'other'] as const

interface Channel {
  name: MixerSource
  el: HTMLAudioElement
  source: MediaElementAudioSourceNode
  gains: Partial<Record<StemName, GainNode>>
  /** Splitter / mergers of a `mix` source. */
  extra: AudioNode[]
  ready: boolean
  /** Smoothed drift (s) or null right after a (re)seek. */
  drift: number | null
  lastSeek: number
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
  private readonly maxRate: number
  private readonly seekCooldown: number

  constructor(private readonly host: MixerHost, opts: MixerOptions = {}) {
    this.createAudio = opts.createAudio ?? (() => new Audio())
    this.tickMs = opts.tickMs ?? 200
    this.hardDrift = opts.hardDriftS ?? 0.12
    this.deadband = opts.deadbandS ?? 0.025
    this.readyTimeout = opts.readyTimeoutMs ?? 15000
    this.maxRate = opts.maxRateDelta ?? 0.01
    this.seekCooldown = opts.seekCooldownMs ?? 2000
  }

  get active(): boolean {
    return this.channels.length > 0 && !this.disposed
  }

  get names(): MixerSource[] {
    return this.channels.map((c) => c.name)
  }

  /**
   * Loads the given stems and starts mixing. Resolves false when Web Audio is unavailable (nothing changed).
   * `gains` are the already-resolved per-stem gains (fader x mute/solo).
   */
  async start(urls: Partial<Record<MixerSource, string>>, gains: MixerGains): Promise<boolean> {
    const out = this.host.output()
    if (!out) return false
    const { ctx, node } = out
    const entries = (Object.entries(urls) as [MixerSource, string][]).filter(([, u]) => Boolean(u))
    if (entries.length === 0) return false
    this.disposed = false
    const t0 = this.host.currentTime()
    for (const [name, url] of entries) {
      const el = this.createAudio()
      el.crossOrigin = 'anonymous'
      el.preload = 'auto'
      // Rate corrections must resample, not time-stretch (the stretcher crackles at 0.99x / 1.01x).
      const pp = el as HTMLAudioElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean }
      pp.preservesPitch = false
      pp.webkitPreservesPitch = false
      pp.mozPreservesPitch = false
      el.src = url
      const source = ctx.createMediaElementSource(el)
      const out: Partial<Record<StemName, GainNode>> = {}
      const extra: AudioNode[] = []
      const addGain = (stem: StemName): GainNode => {
        const gain = ctx.createGain()
        gain.gain.value = clamp01(gains[stem] ?? 1)
        gain.connect(node)
        out[stem] = gain
        return gain
      }
      if (name === 'mix') {
        const splitter = ctx.createChannelSplitter(MIX_ORDER.length * 2)
        source.connect(splitter)
        extra.push(splitter)
        MIX_ORDER.forEach((stem, i) => {
          const pair = ctx.createChannelMerger(2)
          splitter.connect(pair, i * 2, 0)
          splitter.connect(pair, i * 2 + 1, 1)
          pair.connect(addGain(stem))
          extra.push(pair)
        })
      } else source.connect(addGain(name))
      const ch: Channel = { name, el, source, gains: out, extra, ready: false, drift: null, lastSeek: 0 }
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
    for (const [stem, node] of this.channels.flatMap((c) => Object.entries(c.gains) as [StemName, GainNode][])) {
      const g = gains[stem]
      if (g === undefined) continue
      const param = node.gain
      const ctxTime = (node as unknown as { context?: { currentTime: number } }).context?.currentTime
      if (typeof param.setTargetAtTime === 'function' && ctxTime !== undefined) param.setTargetAtTime(clamp01(g), ctxTime, 0.01)
      else param.value = clamp01(g)
    }
  }

  /** One drift-correction / transport-mirroring pass (also called by the interval). */
  tick(force = false): void {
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
        setRate(el, 1)
        c.drift = null
        continue
      }
      const raw = el.currentTime - target
      const now = Date.now()
      if (Math.abs(raw) > this.hardDrift && (force || now - c.lastSeek >= this.seekCooldown)) {
        // A real jump (seek, next track, long stall): re-align once, then let the smoothing settle.
        safeSeek(el, target)
        setRate(el, 1)
        c.drift = null
        c.lastSeek = now
      } else {
        c.drift = c.drift === null ? raw : c.drift * 0.7 + raw * 0.3
        const d = c.drift
        if (Math.abs(d) > this.deadband) {
          // ahead (d > 0): slow down, behind: speed up. Quantised so tiny changes do not touch the element.
          setRate(el, 1 - Math.max(-this.maxRate, Math.min(this.maxRate, d * 0.5)))
        } else if (Math.abs(d) < this.deadband / 2) {
          setRate(el, 1)
        }
      }
      if (el.paused) void el.play().catch(() => undefined)
    }
  }

  /** The clock jumped (seek / next track): re-align immediately instead of waiting for the next tick. */
  resync(): void {
    this.tick(true)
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
      for (const n of [...c.extra, ...Object.values(c.gains)]) n.disconnect()
    }
    this.channels = []
    this.disposed = true
    if (this.muted || wasActive) this.host.muteMain(false)
    this.muted = false
  }
}

function setRate(el: HTMLAudioElement, rate: number): void {
  const q = Math.round(rate * 400) / 400 // 0.25 % steps
  if (Math.abs(el.playbackRate - q) > 1e-6) el.playbackRate = q
}

function safeSeek(el: HTMLAudioElement, t: number): void {
  try {
    el.currentTime = Math.max(0, t)
  } catch {
    /* not seekable yet */
  }
}

