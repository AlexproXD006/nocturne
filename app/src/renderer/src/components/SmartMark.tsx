import type { ReactNode } from 'react'
import { Sparkles } from 'lucide-react'
import { useSmartPlaylistsEnabled } from '../hooks/useSmartPlaylistsEnabled'
import { useT } from '../i18n'
import { cx } from './common'

/** The small icon that tells a smart playlist apart next to its name. */
export function SmartMark({ className }: { className?: string }): ReactNode {
  const tr = useT()
  if (!useSmartPlaylistsEnabled()) return null
  return (
    <>
      <Sparkles className={cx('h-3.5 w-3.5 shrink-0 text-accent', className)} aria-hidden />
      <span className="sr-only">{tr('smart.kind')}</span>
    </>
  )
}
