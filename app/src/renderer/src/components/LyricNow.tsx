import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { Track } from '../api/types'
import { useNowStatus } from '../hooks/useNowPlaying'
import { readPosition, useFrame } from '../hooks/useClock'
import { useLyrics } from '../hooks/useLyrics'
import { useLyricsOffset } from '../hooks/useLyricsOffset'
import { findActiveLine, lineProgress } from '../lyrics/lrc'
import { LEAD_MS, lyricsTime } from '../lyrics/offset'
import { useSettings } from '../store/settings'
import { useT } from '../i18n'

/** The line being sung, filling as it goes. Opens the whole lyrics. Nothing for a song without timed lyrics. */
export function LyricNow({ track, onOpen }: { track: Track; onOpen: () => void }): ReactNode {
  const tr = useT()
  const state = useLyrics(track, useSettings((s) => s.lyrics))
  const lyrics = state.status === 'ready' ? state.lyrics : null
  const lines = useMemo(() => (lyrics?.kind === 'synced' ? lyrics.parsed.lines : null), [lyrics])
  const { offsetMs } = useLyricsOffset(track.id, lyrics && lyrics.kind !== 'none' ? lyrics.offsetMs : undefined)
  const playing = useNowStatus() === 'playing'
  const [at, setAt] = useState(-1)
  const text = useRef<HTMLSpanElement>(null)
  useFrame(() => {
    if (!lines) return
    const ms = lyricsTime(readPosition() * 1000 + LEAD_MS, offsetMs)
    const i = findActiveLine(lines, ms)
    if (i !== at) setAt(i)
    text.current?.style.setProperty('--p', `${Math.round(lineProgress(lines, i, ms, track.duration * 1000) * 100)}%`)
  }, lines !== null && playing)
  if (!lines) return null
  const line = lines[at]?.text || lines[at + 1]?.text || ''
  return (
    <button type="button" aria-label={tr('fs.openLyrics')} onClick={onOpen} className="fs-line">
      <span key={at} ref={text} className={lines[at]?.text ? 'lyric-active-fill fade-up' : 'text-fg-subtle'}>
        {line || '♪'}
      </span>
    </button>
  )
}
