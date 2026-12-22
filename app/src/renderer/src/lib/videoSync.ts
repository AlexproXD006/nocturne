import type { VideoRendition } from '../api/types'

/**
 * Watching a YouTube clip while the song plays: the audio stays the master clock (native player,
 * engine or a Connect device) and a MUTED, video-only <video> follows it. These helpers are pure so
 * the quality and sync rules are testable without a media element.
 */

/** Manual quality cap chosen by the user; 'auto' follows the screen and the network. */
export type VideoQuality = 'auto' | 144 | 240 | 360 | 480 | 720 | 1080

export interface NetworkHint {
  /** navigator.connection.downlink (Mb/s), when the browser exposes it. */
  downlinkMbps?: number
  /** navigator.connection.saveData. */
  saveData?: boolean
}

/** Bitrate head-room: a rendition is picked only if the link is this many times faster. */
const HEADROOM = 1.6
/** Below this, picking by screen size would only blur: never start lower unless the network forces it. */
const MIN_AUTO_HEIGHT = 360

/**
 * The rendition to start with: the smallest one that covers the box on screen (in device pixels),
 * lowered until its bitrate fits the link, capped by the user's choice. `renditions` must be sorted
 * by height ascending (as the server sends them).
 */
export function pickRendition(
  renditions: readonly VideoRendition[],
  opts: { boxHeightPx: number; dpr?: number; net?: NetworkHint; quality?: VideoQuality }
): VideoRendition | null {
  if (renditions.length === 0) return null
  const quality = opts.quality ?? 'auto'
  if (quality !== 'auto') {
    const capped = renditions.filter((r) => r.height <= quality)
    return capped[capped.length - 1] ?? renditions[0]!
  }
  const target = Math.max(MIN_AUTO_HEIGHT, Math.round(opts.boxHeightPx * (opts.dpr ?? 1)))
  let idx = renditions.findIndex((r) => r.height >= target)
  if (idx < 0) idx = renditions.length - 1
  const net = opts.net ?? {}
  if (net.saveData) idx = Math.min(idx, indexAtMost(renditions, 360))
  if (net.downlinkMbps && net.downlinkMbps > 0) {
    const kbps = net.downlinkMbps * 1000
    while (idx > 0 && (renditions[idx]!.bitrateKbps || 0) * HEADROOM > kbps) idx--
  }
  return renditions[idx]!
}

function indexAtMost(renditions: readonly VideoRendition[], height: number): number {
  let idx = 0
  renditions.forEach((r, i) => {
    if (r.height <= height) idx = i
  })
  return idx
}

/**
 * Adaptive quality from playback health (the <video> element does not report throughput): repeated
 * stalls step down one rendition; a long smooth stretch steps back up, waiting longer after each
 * downgrade so a flaky link does not oscillate.
 */
export interface AbrState {
  /** Timestamps (ms) of recent stalls. */
  stalls: number[]
  /** When the current rendition started playing smoothly (ms). */
  since: number
  /** Downgrades so far for this video (backs off the step-up delay). */
  downgrades: number
}

export const STALL_WINDOW_MS = 20_000
export const STALLS_TO_DOWNGRADE = 2
export const STEP_UP_AFTER_MS = 45_000

export function abrStart(now: number): AbrState {
  return { stalls: [], since: now, downgrades: 0 }
}

/** A stall (the video ran out of data while the audio kept going). Returns the new state and the
 *  index to switch to (lower), or null to stay. */
export function abrStall(s: AbrState, idx: number, now: number): { state: AbrState; next: number | null } {
  const stalls = [...s.stalls.filter((t) => now - t < STALL_WINDOW_MS), now]
  if (stalls.length >= STALLS_TO_DOWNGRADE && idx > 0) {
    return { state: { stalls: [], since: now, downgrades: s.downgrades + 1 }, next: idx - 1 }
  }
  return { state: { ...s, stalls }, next: null }
}

/** Periodic check while playing smoothly: one step up (never above `maxIdx`, the screen/network/user cap). */
export function abrTick(s: AbrState, idx: number, maxIdx: number, now: number): { state: AbrState; next: number | null } {
  const wait = STEP_UP_AFTER_MS * 2 ** Math.min(s.downgrades, 3)
  if (idx < maxIdx && s.stalls.length === 0 && now - s.since >= wait) {
    return { state: { ...s, since: now }, next: idx + 1 }
  }
  return { state: s, next: null }
}

/** Drift beyond this is corrected with a seek (a visible jump, but immediate). */
export const SEEK_DRIFT_S = 0.4
/** Drift beyond this (and below SEEK_DRIFT_S) is absorbed by playing slightly faster/slower. */
export const NUDGE_DRIFT_S = 0.06
const NUDGE_RATE = 0.06

/**
 * How to keep the video on the audio clock. `drift` = video time − audio time (s).
 * Returns a seek target or the playback rate to use for the next stretch.
 */
export function syncStep(videoTime: number, audioTime: number): { seek: number | null; rate: number } {
  const drift = videoTime - audioTime
  if (Math.abs(drift) >= SEEK_DRIFT_S) return { seek: Math.max(0, audioTime), rate: 1 }
  if (Math.abs(drift) >= NUDGE_DRIFT_S) return { seek: null, rate: drift > 0 ? 1 - NUDGE_RATE : 1 + NUDGE_RATE }
  return { seek: null, rate: 1 }
}

/** Clip time for a song position: clips have intros and scenes the song does not. Negative = not started yet. */
export function clipTime(sync: readonly (readonly [number, number])[] | undefined, position: number): number {
  let offset = 0
  for (const [i, [from, off]] of (sync ?? []).entries()) if (i === 0 || position >= from) offset = off
  return position + offset
}

/** Signed URLs are re-fetched this long before they expire (the proxy re-resolves YouTube itself). */
export const REFRESH_MARGIN_MS = 5 * 60_000

export function needsRefresh(expiresAt: string, now: number): boolean {
  const t = Date.parse(expiresAt)
  return !Number.isFinite(t) || t - now <= REFRESH_MARGIN_MS
}

/** Index of the highest rendition allowed by the screen, network and user cap (the ABR ceiling). */
export function ceilingIndex(
  renditions: readonly VideoRendition[],
  opts: { boxHeightPx: number; dpr?: number; net?: NetworkHint; quality?: VideoQuality }
): number {
  const r = pickRendition(renditions, opts)
  return r ? renditions.indexOf(r) : -1
}

export function readNetwork(): NetworkHint {
  const c = (globalThis.navigator as Navigator & { connection?: { downlink?: number; saveData?: boolean } } | undefined)?.connection
  return c ? { downlinkMbps: typeof c.downlink === 'number' ? c.downlink : undefined, saveData: c.saveData === true } : {}
}
