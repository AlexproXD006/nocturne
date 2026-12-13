import type { ReactNode } from 'react'
import type { Track } from '../api/types'
import { isStreamed } from '../lib/streamed'
import { useT } from '../i18n'

/** Small "YouTube" tag shown next to the title while a streamed (non-library) item plays. */
export function SourceBadge({ track, className }: { track: Pick<Track, 'id' | 'source'> | null | undefined; className?: string }): ReactNode {
  const tr = useT()
  if (!isStreamed(track)) return null
  return (
    <span
      data-testid="source-badge"
      title={tr('yt.badgeLabel')}
      aria-label={tr('yt.badgeLabel')}
      className={`inline-flex shrink-0 items-center rounded-full bg-white/[0.12] px-1.5 py-px text-[10px] font-bold tracking-wide uppercase ${className ?? ''}`}
    >
      {tr('yt.badge')}
    </span>
  )
}
