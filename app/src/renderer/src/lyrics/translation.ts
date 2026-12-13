import type { LyricsTranslation } from '../api/types'

/**
 * Pairs every original lyric line with its translated line. The server aligns the translation with the
 * original, so equal lengths map by index; otherwise synced lines are matched by start time (<= 0.75 s apart),
 * and as a last resort the non-empty lines are paired in order. Empty (instrumental) lines have no translation.
 */
export function alignTranslation(original: Array<{ time: number; text: string }>, tl: LyricsTranslation['lines']): Array<string | null> {
  const clean = (s: string | undefined): string | null => {
    const v = (s ?? '').trim()
    return v ? v : null
  }
  if (tl.length === original.length) return original.map((o, i) => (o.text.trim() ? clean(tl[i]?.text) : null))

  const timed = tl.some((x) => typeof x.start === 'number') && original.some((o) => o.time > 0)
  if (timed) {
    const used = new Set<number>()
    return original.map((o) => {
      if (!o.text.trim()) return null
      let best = -1
      let bestD = 750
      tl.forEach((x, k) => {
        if (used.has(k) || typeof x.start !== 'number') return
        const d = Math.abs(x.start * 1000 - o.time)
        if (d <= bestD) {
          best = k
          bestD = d
        }
      })
      if (best < 0) return null
      used.add(best)
      return clean(tl[best]!.text)
    })
  }

  const texts = tl.map((x) => clean(x.text)).filter((x): x is string => x !== null)
  let k = 0
  return original.map((o) => (o.text.trim() ? (texts[k++] ?? null) : null))
}

/** True when the translation comes from Genius (human); everything else is shown as machine translation. */
export function isHumanTranslation(source: string): boolean {
  return source.toLowerCase() === 'genius'
}

export interface SnippetPart {
  text: string
  hit: boolean
}

/** Splits a server snippet with «match» marks into text parts. Always text, never HTML. Unbalanced marks are tolerated. */
export function parseSnippet(snippet: string): SnippetPart[] {
  const out: SnippetPart[] = []
  let hit = false
  for (const piece of snippet.split(/([«»])/)) {
    if (piece === '«') hit = true
    else if (piece === '»') hit = false
    else if (piece) out.push({ text: piece, hit })
  }
  return out
}
