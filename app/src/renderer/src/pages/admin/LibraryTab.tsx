import { useMemo, useState, type ReactNode } from 'react'
import { EyeOff, FileText, Loader2, MoreHorizontal, Music, PencilLine, Play, Search, Tags, X } from 'lucide-react'
import type { AdminTrack, HiddenTrack } from '../../api/types'
import { ApiError, describeError } from '../../api/errors'
import { api, playback, useSession } from '../../services'
import { useUi } from '../../store/ui'
import { useNav } from '../../store/nav'
import { usePaged } from '../../hooks/usePaged'
import { resources } from '../../lib/resource'
import { artistNames, formatTime } from '../../lib/format'
import { Artwork, EmptyState, ErrorState, IconButton, Spinner } from '../../components/common'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Menu, useMenu } from '../../components/Menu'
import { EditTrackDialog } from './EditTrackDialog'
import { formatBytes, relativeTime } from './format'
import { LyricsEditDialog } from './LyricsEditDialog'
import type { EditFormat } from './lyrics/edit'
import { Button, Card, Chip, inputClass, useDebounced, useTick } from './ui'
import { t as tl, useT } from '../../i18n'
import { formatNumber } from '../../i18n/format'

interface RowProps {
  t: AdminTrack
  now: number
  onHide: () => void
  onEditLyrics: () => void
  /** Absent when the server cannot change the data of a song. */
  onEditData?: () => void
}

function TrackRow({ t, now, onHide, onEditLyrics, onEditData }: RowProps): ReactNode {
  const tr = useT()
  const { menu, open, close } = useMenu()
  const manageLyrics = (): void => useNav.getState().go({ name: 'admin', tab: 'lyrics' })
  const play = (): void => void playback.playTracks([t], 0, { type: 'tracks', name: 'Admin library' })
  return (
    <li className="flex items-center gap-3 rounded-[14px] p-2 hover:bg-white/[0.04]">
      <button
        type="button"
        onClick={play}
        aria-label={tr('card.play', { title: t.title })}
        className="group relative h-11 w-11 shrink-0 overflow-hidden rounded-[10px]"
      >
        <Artwork images={t.artwork} size={44} className="h-11 w-11" />
        <span className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
          <Play className="h-4 w-4" fill="currentColor" />
        </span>
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <p className="truncate text-sm font-semibold" title={t.title}>{t.title}</p>
          {t.lyrics && <Chip tone="accent" className="!px-1.5 !py-px !text-[10px]"><span className="sr-only">{tr('albl.lyrics')} </span>{t.lyrics.toUpperCase()}</Chip>}
        </div>
        <p className="truncate text-[13px] text-fg-muted">
          {artistNames(t.artists) || tr('albl.unknownArtist')}
          {t.album ? ` · ${t.album.title}` : ''}
        </p>
        <p className="mt-0.5 text-xs text-fg-subtle tabular-nums xl:hidden">
          {[t.format?.toUpperCase(), t.sizeBytes ? formatBytes(t.sizeBytes) : '', tr('albl.playsN', { count: t.playCount ?? 0 })].filter(Boolean).join(' · ')}
        </p>
      </div>
      <div className="hidden shrink-0 items-center gap-5 text-[13px] text-fg-muted tabular-nums xl:flex">
        {t.format && <Chip>{t.format}</Chip>}
        <span className="w-10 text-right">{formatTime(t.duration)}</span>
        <span className="w-16 text-right">{t.sizeBytes ? formatBytes(t.sizeBytes) : '—'}</span>
        <span className="w-16 text-right" title={tr('albl.plays')}>{formatNumber(t.playCount ?? 0)} ▶</span>
        <span className="w-20 text-right">{relativeTime(t.addedAt, now) || '—'}</span>
      </div>
      <div className="hidden shrink-0 items-center gap-3 lg:flex">
        {onEditData && (
          <IconButton label={tr('albl.editDataLabel', { title: t.title })} size="sm" onClick={onEditData}>
            <Tags className="h-4 w-4" />
          </IconButton>
        )}
        <IconButton label={tr('albl.editLyrics', { title: t.title })} size="sm" onClick={onEditLyrics}>
          <PencilLine className="h-4 w-4" />
        </IconButton>
        <IconButton label={tr('albl.manageLyrics', { title: t.title })} size="sm" onClick={manageLyrics}>
          <FileText className="h-4 w-4" />
        </IconButton>
        <IconButton label={tr('albl.hide', { title: t.title })} size="sm" onClick={onHide} className="hover:text-[#ff8f93]">
          <EyeOff className="h-4 w-4" />
        </IconButton>
      </div>
      <button
        type="button"
        aria-label={tr('albl.more', { title: t.title })}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        onClick={(e) => {
          // Dialogs give the focus back to whatever had it when they opened.
          e.currentTarget.focus()
          const r = e.currentTarget.getBoundingClientRect()
          open(r.right, r.bottom)
        }}
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-white/6 hover:text-fg lg:hidden"
      >
        <MoreHorizontal className="h-5 w-5" />
      </button>
      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          onClose={close}
          items={[
            ...(onEditData ? [{ label: tr('albl.editData'), icon: <Tags />, onSelect: onEditData }] : []),
            { label: tr('albl.menuEditLyrics'), icon: <PencilLine />, onSelect: onEditLyrics },
            { label: tr('albl.menuManageLyrics'), icon: <FileText />, onSelect: manageLyrics },
            { label: tr('albl.hideConfirm'), icon: <EyeOff />, onSelect: onHide }
          ]}
        />
      )}
    </li>
  )
}

/** Brings a hidden song back; false (after telling why) when it could not. */
async function recover(t: AdminTrack): Promise<boolean> {
  try {
    await api.adminRestoreTrack(t.id)
    resources.invalidate('')
    useUi.getState().toast(tl('albl.recovered', { title: t.title }))
    return true
  } catch (err) {
    const gone = err instanceof ApiError && err.serverCode === 'file_missing'
    useUi.getState().toast(gone ? tl('albl.fileMissing') : describeError(err), 'error')
    return false
  }
}

function HiddenList({ onRecover }: { onRecover: (t: AdminTrack) => Promise<void> }): ReactNode {
  const tr = useT()
  const paged = usePaged<HiddenTrack>('admin-hidden', (offset, limit, signal) => api.adminHiddenTracks({ offset, limit, signal }), 50)
  const [busy, setBusy] = useState<string | null>(null)
  const now = useTick()

  if (paged.error && paged.items.length === 0) return <ErrorState message={paged.error} onRetry={paged.reload} />
  if (paged.loading && paged.items.length === 0) return <div className="flex justify-center py-16"><Spinner /></div>
  if (paged.items.length === 0) return <EmptyState icon={<EyeOff className="h-8 w-8" strokeWidth={1.5} />} title={tr('albl.noHidden')} hint={tr('albl.noHiddenHint')} />
  return (
    <>
      <ul>
        {paged.items.map((t) => (
          <li key={t.id} className="flex items-center gap-3 rounded-[14px] p-2 hover:bg-white/[0.04]">
            <Artwork images={t.artwork} size={44} className="h-11 w-11 shrink-0 rounded-[10px]" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold" title={t.title}>{t.title}</p>
              <p className="truncate text-[13px] text-fg-muted">
                {artistNames(t.artists) || tr('albl.unknownArtist')}
                {t.album ? ` · ${t.album.title}` : ''}
                {` · ${tr('albl.hiddenWhen', { when: relativeTime(t.hiddenAt, now) })}`}
              </p>
            </div>
            <Button
              className="h-11"
              busy={busy === t.id}
              disabled={busy !== null}
              aria-label={tr('albl.recoverLabel', { title: t.title })}
              onClick={() => {
                setBusy(t.id)
                void onRecover(t).finally(() => setBusy(null))
              }}
            >
              {tr('albl.recover')}
            </Button>
          </li>
        ))}
      </ul>
      <div ref={paged.sentinel} className="flex h-12 items-center justify-center" aria-hidden={!paged.loading}>
        {paged.loading && <Loader2 className="h-4 w-4 animate-spin text-fg-muted" />}
      </div>
      {paged.error && <ErrorState message={paged.error} onRetry={paged.loadMore} />}
    </>
  )
}

export function LibraryTab(): ReactNode {
  const tr = useT()
  const [query, setQuery] = useState('')
  const q = useDebounced(query.trim(), 300)
  const paged = usePaged<AdminTrack>(`admin-tracks:${q}`, (offset, limit, signal) => api.adminTracks({ q: q || undefined, offset, limit, signal }), 50)
  const [removed, setRemoved] = useState<Set<string>>(() => new Set())
  const [showHidden, setShowHidden] = useState(false)
  const [pending, setPending] = useState<AdminTrack | null>(null)
  const [editLyrics, setEditLyrics] = useState<AdminTrack | null>(null)
  const [editData, setEditData] = useState<AdminTrack | null>(null)
  const canEditData = useSession((s) => s.server?.capabilities?.cleanup === true)
  const [lyricsFormat, setLyricsFormat] = useState<Readonly<Record<string, EditFormat | null>>>({})
  const now = useTick()

  const items = useMemo(() => paged.items.filter((t) => !removed.has(t.id)), [paged.items, removed])
  const total = Math.max(0, paged.total - (paged.items.length - items.length))

  const forget = (id: string): void =>
    setRemoved((s) => {
      const n = new Set(s)
      n.delete(id)
      return n
    })

  const undoOrRecover = async (t: AdminTrack): Promise<void> => {
    if (await recover(t)) forget(t.id)
  }

  const hide = async (t: AdminTrack): Promise<void> => {
    setRemoved((s) => new Set(s).add(t.id))
    try {
      await api.adminDeleteTrack(t.id)
      resources.invalidate('')
      useUi.getState().toast(tr('albl.hidden', { title: t.title }), 'info', { action: { label: tr('albl.undo'), run: () => void undoOrRecover(t) } })
    } catch (err) {
      forget(t.id)
      useUi.getState().toast(describeError(err), 'error')
    }
  }

  return (
    <Card
      id="library-title"
      title={tr('albl.title')}
      action={
        <div className="flex items-center gap-3">
          <span className="text-[13px] text-fg-muted tabular-nums">{showHidden || (paged.loading && items.length === 0) ? '' : tr('albl.trackCount', { count: total })}</span>
          <Button className="h-11" variant={showHidden ? 'primary' : 'secondary'} icon={<EyeOff />} aria-pressed={showHidden} onClick={() => setShowHidden((v) => !v)}>
            {tr('albl.hiddenFilter')}
          </Button>
        </div>
      }
    >
      {showHidden ? (
        <HiddenList onRecover={undoOrRecover} />
      ) : (
        <>
          <div className="relative mb-3">
            <Search className="pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2 text-fg-subtle" aria-hidden />
            <input
              type="search"
              role="searchbox"
              aria-label={tr('albl.searchLabel')}
              className={`${inputClass} !pl-11`}
              placeholder={tr('albl.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
            {query && (
              <button type="button" aria-label={tr('search.clear')} onClick={() => setQuery('')} className="absolute top-1/2 right-3 -translate-y-1/2 rounded-full p-1.5 text-fg-subtle hover:text-fg">
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          {paged.error && items.length === 0 ? (
            <ErrorState message={paged.error} onRetry={paged.reload} />
          ) : paged.loading && items.length === 0 ? (
            <div className="flex justify-center py-16"><Spinner /></div>
          ) : items.length === 0 ? (
            <EmptyState icon={<Music className="h-8 w-8" strokeWidth={1.5} />} title={q ? tr('albl.noMatch') : tr('albl.empty')} hint={q ? tr('albl.nothingMatched', { q }) : tr('albl.addFromTab')} />
          ) : (
            <>
              <ul className="-mx-2">
                {items.map((t) => (
                  <TrackRow key={t.id} t={t.id in lyricsFormat ? { ...t, lyrics: lyricsFormat[t.id] } : t} now={now} onHide={() => setPending(t)} onEditLyrics={() => setEditLyrics(t)} onEditData={canEditData ? () => setEditData(t) : undefined} />
                ))}
              </ul>
              <div ref={paged.sentinel} className="flex h-12 items-center justify-center" aria-hidden={!paged.loading}>
                {paged.loading && <Loader2 className="h-4 w-4 animate-spin text-fg-muted" />}
              </div>
              {paged.error && <ErrorState message={paged.error} onRetry={paged.loadMore} />}
            </>
          )}
        </>
      )}

      {editData && <EditTrackDialog track={editData} onClose={() => setEditData(null)} />}

      {editLyrics && (
        <LyricsEditDialog
          track={{ ...editLyrics, lyrics: editLyrics.id in lyricsFormat ? lyricsFormat[editLyrics.id] : editLyrics.lyrics }}
          onClose={() => setEditLyrics(null)}
          onChanged={(stored) => setLyricsFormat((m) => ({ ...m, [editLyrics.id]: stored }))}
        />
      )}

      {pending && (
        <ConfirmDialog
          title={tr('albl.hideQ', { title: pending.title })}
          confirmLabel={tr('albl.hideConfirm')}
          message={tr('albl.hideMsg')}
          onConfirm={() => void hide(pending)}
          onClose={() => setPending(null)}
        />
      )}
    </Card>
  )
}
