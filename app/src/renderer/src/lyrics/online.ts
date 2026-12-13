import type { LyricsSearchResult, LyricsSearchSource } from '../api/types'

export const SOURCE_NAMES: Record<LyricsSearchSource, string> = { lrclib: 'LRCLIB', genius: 'Genius', lyricsmania: 'LyricsMania' }

/** Non-empty lines (the number shown on the source button). */
export function countLines(r: LyricsSearchResult): number {
  return r.lines.filter((l) => l.text.trim() !== '').length
}

export function isTimed(r: LyricsSearchResult): boolean {
  return r.lines.some((l) => l.start !== null)
}

/** The lyrics as plain text, one line per row (paragraph breaks kept). */
export function resultText(r: LyricsSearchResult): string {
  return r.lines.map((l) => l.text).join('\n')
}

function stamp(sec: number): string {
  const cs = Math.round(sec * 100)
  const m = Math.floor(cs / 6000)
  const s = Math.floor((cs % 6000) / 100)
  return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}]`
}

/** LRC text of a timed result (lines without a start are dropped). */
export function resultLrc(r: LyricsSearchResult): string {
  return r.lines
    .filter((l) => l.start !== null)
    .map((l) => `${stamp(l.start as number)} ${l.text}`.trimEnd())
    .join('\n')
}

/** First `max` non-empty lines for the preview and how many more there are. */
export function previewLines(r: LyricsSearchResult, max = 20): { shown: string[]; more: number } {
  const all = r.lines.map((l) => l.text).filter((t) => t.trim() !== '')
  return { shown: all.slice(0, max), more: Math.max(0, all.length - max) }
}
