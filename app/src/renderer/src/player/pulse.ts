import type { TrackPulse } from '../api/types'
import { bandLevel, computeBands, syntheticBands, type Bands } from './analysis'

/**
 * One source of rhythm for every animation. Best first: the server's pulse map of the song (exact beat
 * times on the song's own clock, on every platform), the live analyser (web / desktop engine), and a made-up
 * calm pulse when neither exists (offline, YouTube before it is cached, older servers).
 */
export interface PulseMap {
  trackId: string
  /** Beat times in seconds, ascending. */
  beats: Float64Array
  bass: Uint8Array
  hz: number
  /** Outline of the whole song, 0..255 per slice; empty when the server does not send it. */
  wave: Uint8Array
}

function bytes(text: string | undefined): Uint8Array {
  const raw = atob(text ?? '')
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

export function decodePulse(trackId: string, p: TrackPulse): PulseMap | null {
  try {
    const bass = bytes(p.bass)
    const wave = bytes(p.wave)
    const beats = Float64Array.from((p.beats ?? []).filter((b) => Number.isFinite(b)), (b) => b / 1000)
    if (!(p.hz > 0) || (bass.length === 0 && beats.length === 0 && wave.length === 0)) return null
    return { trackId, beats, bass, hz: p.hz, wave }
  } catch {
    return null
  }
}

/** `count` bars (0..1) out of the outline: the loudest slice of each stretch, so no accent is lost. */
export function waveBars(wave: Uint8Array, count: number): number[] {
  if (wave.length === 0 || count <= 0) return []
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i * wave.length) / count)
    const to = Math.max(from + 1, Math.floor(((i + 1) * wave.length) / count))
    let top = 0
    for (let k = from; k < to; k++) top = Math.max(top, wave[k]!)
    return top / 255
  })
}

/** Bass level (0..1) at `t` seconds, interpolated between frames. */
export function bassAt(m: PulseMap, t: number): number {
  if (m.bass.length === 0) return 0
  const x = Math.max(0, Math.min(m.bass.length - 1, t * m.hz))
  const i = Math.floor(x)
  const a = m.bass[i]!
  const b = m.bass[Math.min(m.bass.length - 1, i + 1)]!
  return (a + (b - a) * (x - i)) / 255
}

/** Index of the last beat at or before `t`, or -1. */
export function beatIndex(m: PulseMap, t: number): number {
  let lo = 0
  let hi = m.beats.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (m.beats[mid]! <= t) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

/** 1 on the beat, falling smoothly to 0 before the next one; scaled by how hard that beat hits. */
export function beatEnvelope(m: PulseMap, t: number): number {
  const i = beatIndex(m, t)
  if (i < 0) return 0
  const at = m.beats[i]!
  const gap = Math.max(0.25, Math.min(1.2, (m.beats[i + 1] ?? at + 0.6) - at))
  const x = (t - at) / gap
  if (x >= 1) return 0
  const force = 0.45 + 0.55 * Math.max(bassAt(m, at), bassAt(m, at + 0.05))
  return (1 - x) ** 2.4 * force
}

let current: PulseMap | null = null
const listeners = new Set<() => void>()
export function setPulseMap(m: PulseMap | null): void {
  if (m === current) return
  current = m
  for (const fn of listeners) fn()
}
/** For what draws the map itself (the wave) and not a frame of it. */
export function onPulseMap(fn: () => void): () => void {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}
export function pulseMap(): PulseMap | null {
  return current
}

interface Analyser {
  readonly reactive: boolean
  readonly frequencyBinCount: number
  readonly sampleRate: number
  getFrequencyData(out: Uint8Array<ArrayBuffer>): boolean
}

/** Reusable per-component state (the FFT buffer and the clock of the made-up pulse). */
export interface PulseReader {
  freq: Uint8Array<ArrayBuffer>
  t: number
}
export const pulseReader = (): PulseReader => ({ freq: new Uint8Array(1024), t: 0 })

/** `live`: the analyser filled `r.freq` in this frame. `beat`: 0..1, or null when the song has no beat map. */
export function readPulse(
  r: PulseReader,
  dt: number,
  src: { engine: Analyser | null; position: number; playing: boolean; map?: PulseMap | null }
): { bands: Bands; bass: number; beat: number | null; live: boolean } {
  r.t += dt
  const { engine, position, playing } = src
  const map = src.map === undefined ? current : src.map
  if (engine && r.freq.length !== engine.frequencyBinCount) r.freq = new Uint8Array(engine.frequencyBinCount)
  const live = Boolean(engine?.reactive && engine.getFrequencyData(r.freq))
  let bands = live ? computeBands(r.freq, engine!.sampleRate) : syntheticBands(r.t, playing)
  if (!map) return { bands, bass: live ? bandLevel(r.freq, engine!.sampleRate, 20, 160) : bands.bass, beat: null, live }
  if (!playing) return { bands, bass: 0.05, beat: 0, live }
  const beat = map.beats.length ? beatEnvelope(map, position) : null
  const bass = 0.12 + 0.55 * Math.max(bassAt(map, position) * 0.8, beat ?? 0)
  if (!live) {
    const mid = 0.22 + 0.3 * (beat ?? bass) + 0.05 * Math.sin(r.t * 1.3 + 1)
    const treble = 0.16 + 0.16 * (beat ?? bass) + 0.05 * Math.sin(r.t * 2.2 + 2)
    bands = { bass, mid, treble, energy: bass * 0.5 + mid * 0.35 + treble * 0.15 }
  }
  return { bands, bass, beat, live }
}
