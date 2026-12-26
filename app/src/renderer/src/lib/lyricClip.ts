import type { LyricLine } from '../lyrics/lrc'

/** The seconds of a song that the chosen lines take, with every time counted from the start of the clip. */

export const CLIP_FPS = 30
export const CLIP_MAX_S = 60

const LEAD_MS = 400
const TAIL_MS = 500
const MIN_MS = 2000
/** How long a line without a known end may hold the clip open (what follows may be a long solo). */
const OPEN_LINE_MS = 7000

export interface ClipWord {
  /** Keeps its trailing space, like `LyricWord`. */
  text: string
  start: number
  end: number
}

export interface ClipLine {
  text: string
  start: number
  words?: ClipWord[]
  background?: string
  /** Second voice of a duet: on the other side. */
  right?: boolean
}

export interface LyricClip {
  /** Where the clip starts in the song, in seconds. */
  start: number
  /** A whole number of frames. */
  seconds: number
  lines: ClipLine[]
}

/** The clip from the first chosen line to the last one, with those in between: they are sung as well. */
export function lyricClip(lines: readonly LyricLine[], selected: readonly number[], offsetMs: number, durationS: number): LyricClip | null {
  const picked = selected.filter((i) => lines[i]?.text)
  if (picked.length === 0) return null
  const from = Math.min(...picked)
  const to = Math.max(...picked)
  const first = lines[from]!
  const last = lines[to]!
  const next = lines[to + 1]
  const known = last.end !== undefined && last.end > last.time ? last.end : null
  const sung = known ?? Math.min(next && next.time > last.time ? next.time : Infinity, last.time + OPEN_LINE_MS)
  // Without cutting into the line that follows: its first word would be heard, and not seen.
  const tail = next?.text && next.time >= sung ? Math.min(TAIL_MS, next.time - sung) : TAIL_MS
  const start = Math.max(0, first.time + offsetMs - LEAD_MS)
  const songEnd = durationS > 0 ? durationS * 1000 : Infinity
  const end = Math.min(songEnd, Math.max(sung + tail + offsetMs, start + MIN_MS))
  if (end - start < 500) return null
  const rel = (ms: number): number => (ms + offsetMs - start) / 1000
  return {
    start: start / 1000,
    seconds: Math.floor(((end - start) / 1000) * CLIP_FPS) / CLIP_FPS,
    lines: lines
      .slice(from, to + 1)
      .filter((l) => l.text)
      .map((l) => ({
        text: l.text,
        start: rel(l.time),
        ...(l.words?.length ? { words: l.words.map((w) => ({ text: w.text, start: rel(w.time), end: rel(w.end) })) } : {}),
        ...(l.background?.text ? { background: l.background.text } : {}),
        ...(l.align === 'end' ? { right: true } : {})
      }))
  }
}
