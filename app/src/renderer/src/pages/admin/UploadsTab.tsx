import { useState, type ReactNode } from 'react'
import { Check, FileUp, Play, X } from 'lucide-react'
import type { UploadReviews } from '../../api/types'
import { describeError } from '../../api/errors'
import { api, playback } from '../../services'
import { uploadsChanged, useUploadReviews } from '../../hooks/useUploads'
import { artistNames, formatTime } from '../../lib/format'
import { useUi } from '../../store/ui'
import { Artwork, EmptyState, ErrorState, Spinner } from '../../components/common'
import { useT } from '../../i18n'
import { formatBytes, relativeTime } from './format'
import { Button, Card, useTick } from './ui'

function ReviewRow({ item, now }: { item: UploadReviews['items'][number]; now: number }): ReactNode {
  const tr = useT()
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const { track } = item
  const { title } = track

  const answer = async (what: 'approve' | 'reject'): Promise<void> => {
    setBusy(what)
    try {
      await api.adminReviewUpload(track.id, what === 'approve')
      useUi.getState().toast(tr(what === 'approve' ? 'rev.approved' : 'rev.rejected', { title }))
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
    } finally {
      setBusy(null)
      // Also when it is refused: its owner may have taken it back meanwhile.
      uploadsChanged()
    }
  }

  return (
    <li className="flex flex-col gap-3 rounded-[14px] p-2 hover:bg-white/[0.04] sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <button
          type="button"
          onClick={() => void playback.playTracks([track], 0, { type: 'tracks', name: tr('rev.title') })}
          aria-label={tr('card.play', { title })}
          className="relative h-12 w-12 shrink-0 overflow-hidden rounded-[10px]"
        >
          <Artwork images={track.artwork} size={48} className="h-12 w-12" />
          <span className="absolute inset-0 flex items-center justify-center bg-black/45">
            <Play className="h-5 w-5" fill="currentColor" aria-hidden />
          </span>
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold" title={title}>{title}</p>
          <p className="truncate text-[13px] text-fg-muted">
            {[artistNames(track.artists) || tr('albl.unknownArtist'), track.album?.title].filter(Boolean).join(' · ')}
          </p>
          <p className="truncate text-xs text-fg-subtle tabular-nums">
            {[tr('rev.by', { name: item.user?.name || '—' }), relativeTime(item.at, now), formatTime(track.duration), formatBytes(item.bytes)].filter(Boolean).join(' · ')}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 gap-2 max-sm:pl-15">
        <Button size="sm" variant="primary" icon={<Check />} busy={busy === 'approve'} disabled={busy !== null} aria-label={tr('rev.approveLabel', { title })} onClick={() => void answer('approve')}>
          {tr('rev.approve')}
        </Button>
        <Button size="sm" icon={<X />} busy={busy === 'reject'} disabled={busy !== null} aria-label={tr('rev.rejectLabel', { title })} onClick={() => void answer('reject')}>
          {tr('rev.reject')}
        </Button>
      </div>
    </li>
  )
}

/** The songs somebody wants everybody to have, and what each account takes up with its own. */
export function UploadsTab(): ReactNode {
  const tr = useT()
  const reviews = useUploadReviews()
  const now = useTick()
  const found = reviews.data
  if (!found) {
    return reviews.error ? (
      <ErrorState message={reviews.error} onRetry={reviews.reload} />
    ) : (
      <div className="flex justify-center py-20">
        <Spinner />
      </div>
    )
  }
  return (
    <div className="space-y-4">
      <Card id="reviews-title" title={tr('rev.title')}>
        {found.items.length === 0 ? (
          <EmptyState icon={<FileUp className="h-9 w-9" strokeWidth={1.4} />} title={tr('rev.empty')} />
        ) : (
          <>
            <p className="mb-3 text-[13px] text-fg-muted">{tr('rev.intro')}</p>
            <ul className="space-y-1">
              {found.items.map((i) => (
                <ReviewRow key={i.track.id} item={i} now={now} />
              ))}
            </ul>
          </>
        )}
      </Card>
      {found.usage.length > 0 && (
        <Card id="upload-usage-title" title={tr('rev.usage')}>
          <p className="mb-3 text-[13px] text-fg-muted">{tr('rev.usageHint')}</p>
          <ul className="divide-y divide-white/[0.06]">
            {found.usage.map((u, i) => (
              <li key={u.user?.id ?? `gone-${i}`} className="flex min-h-11 items-center justify-between gap-4 text-sm">
                <span className="min-w-0 truncate font-medium">{u.user ? u.user.name || '—' : tr('rev.gone')}</span>
                <span className="shrink-0 text-[13px] text-fg-muted tabular-nums">{tr('rev.usageOf', { count: u.count, size: formatBytes(u.bytes) })}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}
