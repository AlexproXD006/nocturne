import { useEffect, type ReactNode } from 'react'
import type { SoundStatus } from '../../api/types'
import { api, useSession } from '../../services'
import { useResource } from '../../hooks/useResource'
import { Card, ProgressBar } from './ui'
import { useT } from '../../i18n'
import { formatNumber } from '../../i18n/format'

const REFRESH_MS = 15_000

/** How far the server is with listening to the library (volume, tempo, key). */
export function SoundCard(): ReactNode {
  const tr = useT()
  const supported = useSession((s) => s.server?.capabilities?.sound === true)
  const { data, reload } = useResource<SoundStatus>(supported ? 'admin:sound' : null, (signal) => api.adminSound(signal))
  const pending = data?.enabled ? data.pending : 0

  useEffect(() => {
    if (pending === 0) return
    const timer = setInterval(reload, REFRESH_MS)
    return () => clearInterval(timer)
  }, [pending, reload])

  if (!data?.enabled || data.tracks === 0) return null
  return (
    <Card id="sound-title" title={tr('adm.sound.title')}>
      <p className="text-[13px] text-fg-muted">{tr('adm.sound.body')}</p>
      <div className="mt-3">
        <ProgressBar value={(data.tracks - pending) / data.tracks} label={tr('adm.sound.title')} />
        <p className="mt-1.5 text-xs text-fg-subtle tabular-nums">
          {pending === 0 ? tr('adm.sound.done', { count: data.heard }) : tr('adm.sound.left', { heard: formatNumber(data.heard), total: formatNumber(data.tracks) })}
          {data.failed > 0 && ` ${tr('adm.sound.failed', { count: data.failed })}`}
        </p>
      </div>
    </Card>
  )
}
