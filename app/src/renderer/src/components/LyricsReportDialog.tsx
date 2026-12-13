import { useId, useState, type ReactNode } from 'react'
import type { LyricsReportReason, Track } from '../api/types'
import { describeError } from '../api/errors'
import { Button, inputClass } from '../pages/admin/ui'
import { api } from '../services'
import { useUi } from '../store/ui'
import { Modal } from './Modal'
import { useT, type MessageKey } from '../i18n'

export const REPORT_REASONS: LyricsReportReason[] = ['wrong_song', 'out_of_sync', 'incomplete', 'other']
export const REPORT_COMMENT_MAX = 500

/** "Wrong lyrics…": pick a reason, add an optional comment, send it to the admins. */
export function LyricsReportDialog({ track, onClose }: { track: Pick<Track, 'id' | 'title'>; onClose: () => void }): ReactNode {
  const tr = useT()
  const [reason, setReason] = useState<LyricsReportReason | null>(null)
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = useId()

  const send = async (): Promise<void> => {
    if (!reason || busy) return
    setBusy(true)
    setError(null)
    try {
      const text = comment.trim()
      await api.reportLyrics(track.id, text ? { reason, comment: text } : { reason })
      useUi.getState().toast(tr('lrep.sent'))
      onClose()
    } catch (err) {
      setError(tr('lrep.failed', { error: describeError(err) }))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={tr('lrep.title')}
      dismissible={!busy}
      onClose={onClose}
      description={tr('lrep.intro', { title: track.title })}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {tr('common.cancel')}
          </Button>
          <Button variant="primary" busy={busy} disabled={!reason} onClick={() => void send()}>
            {tr('lrep.send')}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <fieldset className="space-y-1.5">
          <legend className="sr-only">{tr('lrep.reasons')}</legend>
          {REPORT_REASONS.map((r) => (
            <label key={r} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl bg-white/[0.05] px-3 py-2 text-sm hover:bg-white/[0.09]">
              <input type="radio" name={name} value={r} checked={reason === r} onChange={() => setReason(r)} className="h-4 w-4 accent-[var(--color-accent)]" data-autofocus={r === 'wrong_song' || undefined} />
              {tr(`lrep.reason.${r}` as MessageKey)}
            </label>
          ))}
        </fieldset>
        <div>
          <label htmlFor={`${name}-c`} className="mb-1 block text-[13px] font-medium text-fg-muted">
            {tr('lrep.comment')}
          </label>
          <textarea id={`${name}-c`} value={comment} onChange={(e) => setComment(e.target.value)} maxLength={REPORT_COMMENT_MAX} rows={3} className={`${inputClass} resize-y`} />
        </div>
        <p role="alert" className={`text-sm text-[#ff9b9b] ${error ? '' : 'sr-only'}`}>
          {error ?? ''}
        </p>
      </div>
    </Modal>
  )
}
