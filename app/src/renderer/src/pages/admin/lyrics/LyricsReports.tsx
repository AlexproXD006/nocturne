import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Check, History, PencilLine, X } from 'lucide-react'
import type { LyricsReport } from '../../../api/types'
import { describeError } from '../../../api/errors'
import { Artwork, ErrorState, Spinner } from '../../../components/common'
import { api, useSession } from '../../../services'
import { useUi } from '../../../store/ui'
import { Button, Card, Chip } from '../ui'
import { LyricsEditDialog } from '../LyricsEditDialog'
import { LyricsHistoryDialog } from './LyricsHistoryDialog'
import { useT, type MessageKey } from '../../../i18n'
import { formatRelative } from '../../../i18n/format'

function ago(iso: string): string {
  const t = new Date(iso).getTime()
  return Number.isNaN(t) ? '' : formatRelative(Math.max(0, (Date.now() - t) / 1000))
}

/** Admin: open lyrics reports with Resolve / Dismiss / Open editor / History. Hidden unless the server has lyricsReports. */
export function LyricsReports({ onChanged }: { onChanged?: () => void }): ReactNode {
  const tr = useT()
  const enabled = useSession((s) => s.server?.capabilities?.lyricsReports === true)
  const me = useSession((s) => s.session?.user.id)
  const history = useSession((s) => s.server?.capabilities?.lyricsHistory === true)
  const [items, setItems] = useState<LyricsReport[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [editing, setEditing] = useState<LyricsReport | null>(null)
  const [viewing, setViewing] = useState<LyricsReport | null>(null)
  const [nonce, setNonce] = useState(0)
  const reload = useCallback(() => setNonce((n) => n + 1), [])

  useEffect(() => {
    if (!enabled) return
    const ctrl = new AbortController()
    setError(null)
    api.adminLyricsReports('open', ctrl.signal).then(
      (r) => setItems(r),
      (e: unknown) => {
        if (!ctrl.signal.aborted) setError(describeError(e))
      }
    )
    return () => ctrl.abort()
  }, [enabled, nonce])

  if (!enabled) return null

  const act = async (r: LyricsReport, action: 'resolved' | 'dismissed'): Promise<void> => {
    setBusy(r.id)
    try {
      await api.adminResolveLyricsReport(r.id, action)
      setItems((l) => (l ?? []).filter((x) => x.id !== r.id))
      useUi.getState().toast(tr(action === 'resolved' ? 'lrepa.resolved' : 'lrepa.dismissed'))
    } catch (e) {
      useUi.getState().toast(describeError(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card id="lyrics-reports-title" title={`${tr('lrepa.title')}${items && items.length ? ` (${items.length})` : ''}`}>
      <div data-testid="lyrics-reports">
        {error && <ErrorState message={error} onRetry={reload} />}
        {!items && !error && (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        )}
        {items && items.length === 0 && (
          <div className="py-2">
            <p className="text-sm font-semibold">{tr('lrepa.empty')}</p>
            <p className="text-[13px] text-fg-muted">{tr('lrepa.emptyHint')}</p>
          </div>
        )}
        {items && items.length > 0 && (
          <ul className="space-y-2">
            {items.map((r) => (
              <li key={r.id} data-testid="lyrics-report" className="rounded-[14px] bg-white/[0.04] p-3">
                <div className="flex items-start gap-3">
                  <Artwork images={r.track.artwork ?? []} size={44} className="h-11 w-11 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold" title={r.track.title}>
                      {r.track.title}
                    </p>
                    <p className="truncate text-[13px] text-fg-muted">{r.track.artist}</p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                      <Chip tone="warn">{tr(`lrep.reason.${r.reason}` as MessageKey)}</Chip>
                      <span className="text-[12px] text-fg-subtle">
                        {tr('lrepa.by', { name: r.user.name })} · {ago(r.createdAt)}
                      </span>
                    </div>
                    <p className={`mt-1.5 text-[13px] ${r.comment ? 'text-fg' : 'text-fg-subtle'}`}>{r.comment || tr('lrepa.noComment')}</p>
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap justify-end gap-1.5">
                  <Button size="sm" icon={<PencilLine />} onClick={() => setEditing(r)} aria-label={`${tr('lrepa.openEditor')}: ${r.track.title}`}>
                    {tr('lrepa.openEditor')}
                  </Button>
                  {history && (
                    <Button size="sm" icon={<History />} onClick={() => setViewing(r)} aria-label={`${tr('lrepa.history')}: ${r.track.title}`}>
                      {tr('lrepa.history')}
                    </Button>
                  )}
                  <Button size="sm" icon={<X />} busy={busy === r.id} disabled={busy !== null} onClick={() => void act(r, 'dismissed')} aria-label={tr('lrepa.actionLabel', { action: tr('lrepa.dismiss'), title: r.track.title })}>
                    {tr('lrepa.dismiss')}
                  </Button>
                  <Button size="sm" variant="primary" icon={<Check />} busy={busy === r.id} disabled={busy !== null} onClick={() => void act(r, 'resolved')} aria-label={tr('lrepa.actionLabel', { action: tr('lrepa.resolve'), title: r.track.title })}>
                    {tr('lrepa.resolve')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {editing && (
        <LyricsEditDialog
          track={{ id: editing.track.id, title: editing.track.title, artists: editing.track.artist ? [{ id: '', name: editing.track.artist }] : [] }}
          userMode
          isAdmin
          currentUserId={me}
          onClose={() => setEditing(null)}
          onChanged={onChanged}
        />
      )}
      {viewing && <LyricsHistoryDialog track={viewing.track} onClose={() => setViewing(null)} onReverted={onChanged} />}
    </Card>
  )
}
