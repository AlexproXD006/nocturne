import type { LyricLine } from '../lyrics/lrc'

/** The seconds of a song that the chosen lines take, with every time counted from the start of the clip. */

export const CLIP_FPS = 60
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

/** How far from the line that was chosen for the user the first one they choose may be for both to stay. */
const NEAR_LINES = 4

/**
 * Chooses or leaves line `i`. `given` is the line that was chosen for the user when they started and has not been
 * confirmed: if they go for lines far from it, it is no longer on the screen and they would not know that it counts.
 */
export function pickLine(selected: readonly number[], i: number, given: number | null, max: number): number[] {
  if (selected.includes(i)) return selected.filter((x) => x !== i)
  const kept = given !== null && Math.abs(i - given) > NEAR_LINES ? selected.filter((x) => x !== given) : selected
  return kept.length >= max ? [...kept] : [...kept, i].sort((a, b) => a - b)
}

/**
 * The chosen lines that have to go for the rest to fit in a clip: those on the other side of the longest wait, as many
 * times as needed. Empty when leaving lines out is not the answer: they fit, or they are sung one after another.
 */
export function strayLines(lines: readonly LyricLine[], selected: readonly number[], offsetMs: number, durationS: number): number[] {
  const all = selected.filter((i) => lines[i]?.text).sort((a, b) => a - b)
  let kept = all
  while ((lyricClip(lines, kept, offsetMs, durationS)?.seconds ?? 0) > CLIP_MAX_S) {
    let cut = 0
    let longest = 0
    for (let k = 1; k < kept.length; k++) {
      const [a, b] = [kept[k - 1]!, kept[k]!]
      const wait = lines[b]!.time - lines[a]!.time
      if (wait > longest && lines.slice(a + 1, b).some((l) => l.text)) [cut, longest] = [k, wait]
    }
    if (cut === 0) return []
    kept = cut * 2 >= kept.length ? kept.slice(0, cut) : kept.slice(cut)
  }
  return all.filter((i) => !kept.includes(i))
}
