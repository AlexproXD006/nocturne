import { useEffect, useState, type ReactNode } from 'react'
import type { LyricsVersion } from '../../../api/types'
import { describeError } from '../../../api/errors'
import { Modal } from '../../../components/Modal'
import { Spinner } from '../../../components/common'
import { invalidateLyrics } from '../../../hooks/useLyrics'
import { api } from '../../../services'
import { useUi } from '../../../store/ui'
import { Button } from '../ui'
import { useT } from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'

/** Admin: earlier stored versions of a track's lyrics, with "Restore". Needs capability lyricsHistory. */
export function LyricsHistoryDialog({ track, onClose, onReverted }: { track: { id: string; title: string }; onClose: () => void; onReverted?: () => void }): ReactNode {
  const tr = useT()
  const [versions, setVersions] = useState<LyricsVersion[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    const ctrl = new AbortController()
    api.adminLyricsHistory(track.id, ctrl.signal).then(
      (v) => setVersions(v),
      (e: unknown) => {
        if (!ctrl.signal.aborted) setError(describeError(e))
      }
    )
    return () => ctrl.abort()
  }, [track.id])

  const revert = async (v: LyricsVersion): Promise<void> => {
    setBusy(v.id)
    setError(null)
    try {
      await api.adminRevertLyrics(track.id, v.id)
      invalidateLyrics(track.id)
      useUi.getState().toast(tr('lhist.reverted'))
      onReverted?.()
      onClose()
    } catch (e) {
      setError(describeError(e))
      setBusy(null)
    }
  }

  return (
    <Modal title={tr('lhist.title')} description={track.title} size="md" onClose={onClose} footer={<Button onClick={onClose}>{tr('common.close')}</Button>}>
      <div className="space-y-2" data-testid="lyrics-history">
        {error && <p role="alert" className="text-sm text-[#ff9b9b]">{error}</p>}
        {!versions && !error && <Spinner />}
        {versions?.length === 0 && <p className="text-sm text-fg-muted">{tr('lhist.empty')}</p>}
        {versions?.map((v) => (
          <div key={v.id} className="flex items-center gap-3 rounded-[14px] bg-white/[0.05] px-3 py-2">
            <div className="min-w-0 flex-1 text-sm">
              <p className="font-semibold">
                {formatDateTime(v.at)}
                {v.by ? <span className="font-normal text-fg-muted"> · {tr('lhist.by', { name: v.by })}</span> : null}
              </p>
              <p className="text-[13px] text-fg-muted">
                {tr('lhist.entry', { lines: v.lines, format: v.format.toUpperCase() })}
                {v.source ? ` · ${v.source}` : ''}
              </p>
            </div>
            <Button size="sm" busy={busy === v.id} disabled={busy !== null} onClick={() => void revert(v)}>
              {tr('lhist.revert')}
            </Button>
          </div>
        ))}
      </div>
    </Modal>
  )
}
