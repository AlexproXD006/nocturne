import { parseLrc } from './lrc'

/**
 * Pure model of "tap to sync": the user hears the song and taps at the start of every line.
 * Times are integer milliseconds. Nothing here touches the player or the DOM.
 */

export interface SyncLine {
  text: string
  /** Start in ms, or null while the line has no stamp yet / was skipped (filled in by `finalize`). */
  time: number | null
  /** True for a skipped line whose time is only an estimate. */
  estimated?: boolean
}

export interface TapState {
  lines: SyncLine[]
  /** Index of the line waiting for its tap; === lines.length once everything is stamped. */
  cursor: number
}

/** Typical human reaction delay: a tap lands this much after the line really began. */
export const TAP_LAG_MS = 150
/** Fine-tune step. */
export const FINE_STEP_MS = 100
/** How far "Undo" rewinds, before the line that is being redone. */
export const UNDO_REWIND_MS = 3000
/** Spacing used for estimated lines after the last stamp. */
const TAIL_SPACING_MS = 3000

/** Lines to sync from pasted text: LRC tags and metadata are stripped, blank lines dropped. */
export function linesFromText(text: string): string[] {
  const parsed = parseLrc(text)
  const raw = parsed.synced ? parsed.lines.map((l) => l.text) : text.split(/\r?\n/)
  return raw.map((l) => l.trim()).filter(Boolean)
}

/** Existing synced lyrics as editable lines (instrumental gaps keep an empty text). */
export function linesFromLrc(text: string, shiftMs = 0): SyncLine[] {
  return parseLrc(text).lines.map((l) => ({ text: l.text, time: Math.max(0, Math.round(l.time + shiftMs)) }))
}

export function newTapState(texts: string[]): TapState {
  return { lines: texts.map((text) => ({ text, time: null })), cursor: 0 }
}

export function isDone(s: TapState): boolean {
  return s.cursor >= s.lines.length
}

export function stampedCount(s: TapState): number {
  return s.lines.filter((l) => l.time !== null && !l.estimated).length
}

function lastStamp(lines: SyncLine[], before: number): number {
  for (let i = before - 1; i >= 0; i--) {
    const t = lines[i]!.time
    if (t !== null) return t
  }
  return 0
}

/** Stamps the current line at `positionMs` (minus the reaction lag, never before the previous stamp). */
export function tap(s: TapState, positionMs: number): TapState {
  if (isDone(s)) return s
  const time = Math.max(lastStamp(s.lines, s.cursor), Math.round(positionMs - TAP_LAG_MS), 0)
  const lines = s.lines.slice()
  lines[s.cursor] = { text: lines[s.cursor]!.text, time }
  return { lines, cursor: s.cursor + 1 }
}

/** Skips the current line: it gets an estimated time between its neighbours when finishing. */
export function skip(s: TapState): TapState {
  if (isDone(s)) return s
  const lines = s.lines.slice()
  lines[s.cursor] = { text: lines[s.cursor]!.text, time: null, estimated: true }
  return { lines, cursor: s.cursor + 1 }
}

/** Takes back the last tap (or skip). `seekMs` is where playback should jump (3 s before that line), or null. */
export function undo(s: TapState, positionMs: number): { state: TapState; seekMs: number | null } {
  if (s.cursor <= 0) return { state: s, seekMs: null }
  const i = s.cursor - 1
  const prev = s.lines[i]!
  const lines = s.lines.slice()
  lines[i] = { text: prev.text, time: null }
  const from = prev.time ?? positionMs
  return { state: { lines, cursor: i }, seekMs: Math.max(0, from - UNDO_REWIND_MS) }
}

/** Fills unstamped lines (skipped / not reached) by interpolation and keeps times non-decreasing. */
export function finalize(lines: SyncLine[], durationMs = 0): SyncLine[] {
  const out = lines.map((l) => ({ ...l }))
  let i = 0
  while (i < out.length) {
    if (out[i]!.time !== null) {
      i++
      continue
    }
    let j = i
    while (j < out.length && out[j]!.time === null) j++
    const n = j - i
    const a = i > 0 ? out[i - 1]!.time! : 0
    const b = j < out.length ? out[j]!.time! : null
    for (let k = 0; k < n; k++) {
      let t: number
      if (b !== null) t = a + ((b - a) * (k + 1)) / (n + 1)
      else {
        t = a + TAIL_SPACING_MS * (k + 1)
        if (durationMs > 0) t = Math.min(t, Math.max(a, durationMs))
      }
      out[i + k] = { ...out[i + k]!, time: Math.round(t), estimated: true }
    }
    i = j
  }
  for (let k = 1; k < out.length; k++) if (out[k]!.time! < out[k - 1]!.time!) out[k]!.time = out[k - 1]!.time
  return out
}

/** Moves one line by `deltaMs`, kept between its neighbours so the order never changes. */
export function nudgeLine(lines: SyncLine[], i: number, deltaMs: number): SyncLine[] {
  const cur = lines[i]
  if (!cur || cur.time === null) return lines
  return setLineTime(lines, i, cur.time + deltaMs)
}

export function setLineTime(lines: SyncLine[], i: number, ms: number): SyncLine[] {
  const cur = lines[i]
  if (!cur) return lines
  const lo = i > 0 ? (lines[i - 1]!.time ?? 0) : 0
  const hi = i < lines.length - 1 ? (lines[i + 1]!.time ?? Infinity) : Infinity
  const time = Math.round(Math.min(hi, Math.max(lo, ms)))
  if (time === cur.time) return lines
  const out = lines.slice()
  out[i] = { text: cur.text, time }
  return out
}

/** Times with a global offset applied (never negative). */
export function withOffset(lines: SyncLine[], offsetMs: number): SyncLine[] {
  return lines.map((l) => ({ ...l, time: Math.max(0, Math.round((l.time ?? 0) + offsetMs)) }))
}

/** "mm:ss.xx" (centiseconds, rounded). */
export function formatStamp(ms: number): string {
  const cs = Math.max(0, Math.round(ms / 10))
  const mm = Math.floor(cs / 6000)
  const ss = Math.floor((cs % 6000) / 100)
  const xx = cs % 100
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(xx).padStart(2, '0')}`
}

/** LRC document: one `[mm:ss.xx]text` per line. */
export function toLrc(lines: SyncLine[], offsetMs = 0): string {
  return withOffset(lines, offsetMs)
    .map((l) => `[${formatStamp(l.time ?? 0)}]${l.text}`)
    .join('\n')
}

/** "m:ss.s" for the fine-tune rows. */
export function formatTenths(ms: number): string {
  const ds = Math.max(0, Math.round(ms / 100))
  const m = Math.floor(ds / 600)
  const s = Math.floor((ds % 600) / 10)
  return `${m}:${String(s).padStart(2, '0')}.${ds % 10}`
}

/** Parses "1:23", "83" or "1:23.5" into ms; null when invalid. */
export function parseClock(text: string): number | null {
  const m = /^\s*(?:(\d{1,3}):)?(\d{1,4})(?:[.,](\d{1,3}))?\s*$/.exec(text)
  if (!m) return null
  const min = m[1] ? Number(m[1]) : 0
  const sec = Number(m[2])
  if (m[1] && sec >= 60) return null
  const frac = m[3] ? Number(m[3].padEnd(3, '0')) : 0
  return (min * 60 + sec) * 1000 + frac
}

/** Index of the line playing at `ms` (-1 before the first). Lines are sorted. */
export function lineAt(lines: SyncLine[], ms: number): number {
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if ((lines[mid]!.time ?? 0) <= ms) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return ans
}
