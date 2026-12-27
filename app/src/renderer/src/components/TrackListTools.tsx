import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDownToLine, Heart, ListEnd, ListStart, MoreHorizontal, Play, Plus, Search, Shuffle, SquareCheckBig, Trash2, X } from 'lucide-react'
import type { Track } from '../api/types'
import { playback, sendLike, useOffline } from '../services'
import { useLikes } from '../store/likes'
import { usePlaylistUi } from '../store/playlists'
import { useUi } from '../store/ui'
import { describeError } from '../api/errors'
import { mapLimit } from '../lib/bulk'
import { useT } from '../i18n'
import { formatNumber } from '../i18n/format'
import { useStuck } from '../hooks/useStuck'
import { isStreamed } from '../lib/streamed'
import { Menu, useMenu } from './Menu'
import { usePlaylistsEnabled } from './Playlists'
import { cx } from './common'

const grouped = (n: number): string => formatNumber(n, { useGrouping: 'always' })

/** Play and shuffle, as the first thing of a toolbar. */
export function PlayPair({ onPlay, onShuffle, disabled }: { onPlay: () => void; onShuffle: () => void; disabled: boolean }): ReactNode {
  const tr = useT()
  return (
    <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
      <button type="button" aria-label={tr('page.play')} disabled={disabled} onClick={onPlay} className="play-dot h-11 w-11 md:h-10 md:w-10">
        <Play className="is-play h-5 w-5" fill="currentColor" />
      </button>
      <button type="button" aria-label={tr('page.shuffle')} title={tr('page.shuffle')} disabled={disabled} onClick={onShuffle} className="btn btn-quiet btn-icon">
        <Shuffle />
      </button>
    </div>
  )
}

/** Sticky strip above a list: expandable search field (with "12 of 1,795") and the Select toggle. */
export function ListToolbar({
  searchable,
  selectable,
  query,
  onQuery,
  shown,
  total,
  selecting,
  onToggleSelect,
  offlineOnly,
  onToggleOffline,
  extra,
  lead
}: {
  searchable: boolean
  selectable: boolean
  query: string
  onQuery: (q: string) => void
  shown: number
  total: number
  selecting: boolean
  onToggleSelect: () => void
  /** "Available offline" filter chip (omitted when there is no handler). */
  offlineOnly?: boolean
  onToggleOffline?: () => void
  /** Another control of the page (e.g. the playlist's sort order). */
  extra?: ReactNode
  /** What goes first (play and shuffle). */
  lead?: ReactNode
}): ReactNode {
  const tr = useT()
  const [open, setOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const expanded = open || query !== ''
  useEffect(() => {
    if (open) input.current?.focus()
  }, [open])
  // Its ground is only there while songs pass under it.
  const { mark, sticky, stuck } = useStuck<HTMLDivElement, HTMLDivElement>()
  return (
    <>
      <div ref={mark} aria-hidden className="-mb-px h-px" />
      <div ref={sticky} data-stuck={stuck || undefined} className="g-tools sticky top-[var(--stick)] z-10 flex min-h-14 items-center gap-1.5 px-3 py-1.5 data-stuck:bg-ink-900/70 data-stuck:backdrop-blur-xl">
        {!(expanded && query !== '') && lead}
        {searchable && (
          <div className={cx('tools-search flex h-11 items-center rounded-full bg-white/[0.11] md:h-10', expanded ? 'min-w-0 flex-1 pr-4 md:max-w-sm' : 'shrink-0')}>
            <button type="button" aria-label={tr('ts.search')} onClick={() => setOpen(true)} className="flex h-full w-11 shrink-0 items-center justify-center text-fg md:w-10">
              <Search className="h-[18px] w-[18px]" />
            </button>
            {expanded && (
              <>
                <input
                  ref={input}
                  type="search"
                  value={query}
                  onChange={(e) => onQuery(e.target.value)}
                  onBlur={() => setOpen(false)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      onQuery('')
                      setOpen(false)
                      e.currentTarget.blur()
                    }
                  }}
                  placeholder={tr('ts.placeholder')}
                  aria-label={tr('ts.search')}
                  className="min-w-0 flex-1 appearance-none bg-transparent text-sm text-fg outline-none placeholder:text-fg-subtle [&::-webkit-search-cancel-button]:hidden"
                />
                {query !== '' && (
                  <>
                    <span className="shrink-0 text-xs text-fg-muted tabular-nums">{tr('ts.count', { shown: grouped(shown), total: grouped(total) })}</span>
                    <button type="button" aria-label={tr('ts.clear')} onMouseDown={(e) => e.preventDefault()} onClick={() => onQuery('')} className="shrink-0 text-fg-muted hover:text-fg">
                      <X className="h-4 w-4" />
                    </button>
                  </>
              )}
            </>
          )}
        </div>
      )}
      {!expanded && extra}
      {onToggleOffline && !expanded && (
        <button
          type="button"
          aria-pressed={offlineOnly}
          onClick={onToggleOffline}
          className={cx('btn max-sm:w-11 max-sm:p-0', offlineOnly ? 'btn-main' : 'btn-quiet', !selectable && 'ml-auto')}
        >
          <ArrowDownToLine />
          <span className="max-sm:hidden">{tr('offline.filter')}</span>
        </button>
      )}
      {selectable && (
        <button
          type="button"
          aria-pressed={selecting}
          onClick={onToggleSelect}
          aria-label={selecting ? tr('bk.done') : tr('bk.select')}
          className={cx('btn ml-auto max-sm:w-11 max-sm:p-0', selecting ? 'btn-light' : 'btn-quiet')}
        >
          <SquareCheckBig />
          <span className="max-sm:hidden">{selecting ? tr('bk.done') : tr('bk.select')}</span>
        </button>
      )}
    </div>
    </>
  )
}

function PickAction({ label, name, icon, onClick, disabled }: { /** What is read aloud. */ label: string; /** What is written, shorter. */ name: string; icon: ReactNode; onClick: () => void; disabled: boolean }): ReactNode {
  return (
    <button type="button" aria-label={label} disabled={disabled} onClick={onClick} className="pick-action">
      <span className="pick-icon">{icon}</span>
      {name}
    </button>
  )
}

/** What can be done with the picked songs: a pill over the player bar on a computer, a sheet on a phone. */
export function BulkBar({
  tracks,
  allSelected,
  onSelectAll,
  onClose,
  onPlay,
  onRemove
}: {
  tracks: Track[]
  allSelected: boolean
  onSelectAll: () => void
  onClose: () => void
  onPlay: () => void
  /** Only on playlists the user may edit. */
  onRemove?: () => void
}): ReactNode {
  const tr = useT()
  const playlists = usePlaylistsEnabled()
  const toast = useUi((s) => s.toast)
  const { menu, open, close } = useMenu()
  const n = tracks.length
  const none = n === 0

  const like = async (): Promise<void> => {
    const todo = tracks.filter((t) => !useLikes.getState().isLiked(t.id, t.liked))
    if (todo.length === 0) return toast(tr('bk.allLiked'))
    try {
      await mapLimit(todo, 6, (t) => useLikes.getState().toggle(t.id, false, (id, l) => sendLike(id, l)).then(() => undefined))
      toast(tr('bk.liked', { count: todo.length }))
    } catch (err) {
      toast(describeError(err), 'error')
    }
  }
  const done = (fn: () => void) => () => {
    if (none) return
    fn()
    onClose()
  }
  const own = tracks.filter((t) => !isStreamed(t))

  if (typeof document === 'undefined') return null
  return createPortal(
    <div role="toolbar" aria-label={tr('bk.bar')} className="pick-bar">
      <div className="pick-head">
        <span className="font-semibold whitespace-nowrap tabular-nums" aria-live="polite">
          {tr('bk.songs', { count: n })}
        </span>
        <button type="button" onClick={onSelectAll} className="pick-text">
          {allSelected ? tr('bk.selectNone') : tr('bk.selectAll')}
        </button>
        <button type="button" onClick={onClose} className="pick-text pick-done">
          {tr('bk.done')}
        </button>
      </div>
      <div className="pick-actions">
        <PickAction label={tr('bk.play')} name={tr('bk.play')} icon={<Play fill="currentColor" />} disabled={none} onClick={done(onPlay)} />
        <PickAction
          label={tr('bk.queue')}
          name={tr('bk.queueShort')}
          icon={<ListEnd />}
          disabled={none}
          onClick={done(() => {
            playback.addToQueue(tracks)
            toast(tr('bk.queued', { count: n }))
          })}
        />
        {playlists && <PickAction label={tr('bk.addToPlaylist')} name={tr('bk.listShort')} icon={<Plus />} disabled={none} onClick={done(() => usePlaylistUi.getState().openPicker(tracks))} />}
        <PickAction
          label={tr('bk.download')}
          name={tr('bk.download')}
          icon={<ArrowDownToLine />}
          disabled={own.length === 0}
          onClick={done(() => {
            void useOffline.getState().downloadTracks(own)
            toast(tr('dl.queued', { count: own.length }))
          })}
        />
        <button
          type="button"
          aria-label={tr('bk.more')}
          aria-haspopup="menu"
          disabled={none}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            open(r.right - 208, r.top - 8)
          }}
          className="pick-action"
        >
          <span className="pick-icon">
            <MoreHorizontal />
          </span>
          <span className="md:hidden">{tr('bk.moreShort')}</span>
        </button>
      </div>
      <button type="button" aria-label={tr('bk.close')} title={tr('bk.close')} onClick={onClose} className="pick-close">
        <X className="h-5 w-5" />
      </button>
      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          above
          onClose={close}
          items={[
            {
              label: tr('bk.next'),
              icon: <ListStart />,
              onSelect: done(() => {
                playback.addNext(tracks)
                toast(tr('bk.willNext', { count: n }))
              })
            },
            { label: tr('bk.like'), icon: <Heart />, onSelect: done(() => void like()) },
            ...(onRemove ? [{ label: tr('bk.remove'), icon: <Trash2 />, onSelect: onRemove }] : [])
          ]}
        />
      )}
    </div>,
    document.body
  )
}
