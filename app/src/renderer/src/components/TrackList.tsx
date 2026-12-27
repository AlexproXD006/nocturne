import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { ArrowDownToLine, Check, GripVertical, ListEnd, MoreHorizontal, Pause, Play } from 'lucide-react'
import type { PlaylistTrack, Track } from '../api/types'
import type { QueueContext } from '../player/queue'
import { playback, useOffline, usePlayer } from '../services'
import { useAvailability } from '../hooks/useAvailability'
import { useVirtualRows } from '../hooks/useVirtualRows'
import { useNowContext, useNowPlaying, useNowTrack } from '../hooks/useNowPlaying'
import { useNav } from '../store/nav'
import { useUi } from '../store/ui'
import { useLikes } from '../store/likes'
import { artistNames, formatTime } from '../lib/format'
import { Artwork, LikeButton, cx } from './common'
import { useMenu } from './Menu'
import { UserAvatar } from './UserAvatar'
import { TrackMenu } from './trackMenu'
import { useT } from '../i18n'
import { FastScroll } from './FastScroll'
import { BulkBar, ListToolbar, PlayPair } from './TrackListTools'
import { ConfirmDialog } from './ConfirmDialog'
import { filterIndices, selectionClick, toggleAll, type SelectionState } from '../lib/bulk'
import { playList } from '../lib/playAll'
import { letterFor, sortText, type SortKey } from '../lib/fastScroll'

/** Height of a song row (`.tl-row` in nocturne.css). */
export const TRACK_ROW_H = 60

const NAV_KEYS = ['ArrowDown', 'ArrowUp', 'Home', 'End']

/** Scrolls first (the row's scroll margins clear the sticky bars), then focuses. */
function reveal(row: HTMLElement): void {
  row.scrollIntoView?.({ block: 'nearest' })
  row.focus({ preventScroll: true })
}

/** Indices into `tracks` that pass the text and "available offline" filters. */
function shownIndices(tracks: Track[], query: string, offlineOnly: boolean, available: Record<string, unknown>): number[] {
  const idx = filterIndices(tracks, query)
  return offlineOnly ? idx.filter((i) => tracks[i]!.id in available) : idx
}

export function Equalizer({ paused }: { paused?: boolean }): ReactNode {
  return (
    <span className={cx('eq inline-flex h-3.5 items-end gap-[2px]', paused && 'paused')} aria-hidden>
      <span style={{ height: '100%' }} />
      <span style={{ height: '70%' }} />
      <span style={{ height: '85%' }} />
    </span>
  )
}

/** Under a finger they are too small to aim at, and the row plays wherever it is touched: the menu has the way to the artist. */
function ArtistLinks({ track, touched }: { track: Track; touched: RefObject<boolean> }): ReactNode {
  const go = useNav((s) => s.go)
  return (
    <>
      {track.artists.map((a, i) => (
        <span key={a.id}>
          {i > 0 && ', '}
          <button
            type="button"
            onClick={(e) => {
              if (touched.current && e.detail > 0) return // with the keyboard there is no detail
              e.stopPropagation()
              go({ name: 'artist', id: a.id })
            }}
            className="hover:text-fg hover:underline"
          >
            {a.name}
          </button>
        </span>
      ))}
    </>
  )
}

interface RowProps {
  track: Track
  index: number
  /** What the number column shows. */
  number: number | string
  showArt: boolean
  showAlbum: boolean
  showSound: boolean
  /** Playlist that several people fill: says who added the song. */
  showAddedBy: boolean
  isCurrent: boolean
  isPlaying: boolean
  onPlay: (index: number) => void
  /** Editable playlist: adds "Remove from this playlist" to the row menu. */
  onRemove?: (index: number) => void
  /** Editable playlist (desktop): drag-and-drop reordering via a grip handle. */
  dnd?: { start: (index: number) => void; drop: (index: number) => void; end: () => void }
  /** Multi-select mode: rows show a checkbox and clicks toggle instead of playing. */
  selecting?: boolean
  selected?: boolean
  /** Click on a row while selecting (or with Ctrl/Cmd): toggles / extends the selection. */
  onSelect?: (index: number, shift: boolean) => void
  /** Long press on touch: enters selection mode with this row selected. */
  onLongPress?: (index: number) => void
  /** The one row of the table reachable with Tab. */
  tabStop: boolean
  rowIndex: number
  /** Set on a row kept while out of view: its place (px) from the top of the rows. */
  offset?: number
}

const TrackRow = memo(function TrackRow({ track, index, number, showArt, showAlbum, showSound, showAddedBy, isCurrent, isPlaying, onPlay, onRemove, dnd, selecting, selected, onSelect, onLongPress, tabStop, rowIndex, offset }: RowProps): ReactNode {
  const tr = useT()
  const { menu, open, close } = useMenu()
  const go = useNav((s) => s.go)
  const toast = useUi((s) => s.toast)
  const avail = useAvailability(track.id)
  const liked = useLikes((s) => s.overrides[track.id] ?? track.liked === true)
  const unavailable = avail === 'unavailable'
  const by = showAddedBy ? (track as PlaylistTrack).addedBy : undefined
  // The row only becomes draggable while the mouse is down on the grip, so touch scrolling and
  // text selection elsewhere in the row behave normally.
  const [armed, setArmed] = useState(false)
  const [over, setOver] = useState(false)
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null)
  const touched = useRef(false)
  const swallowClick = useRef(false)
  const cancelPress = (): void => {
    if (press.current) clearTimeout(press.current.timer)
    press.current = null
  }
  const swipe = useSwipeRight(() => quickQueue(), !selecting && !unavailable)

  /** The song that is on starts again: to go on where it was there is the player bar. */
  const activate = (): void => {
    if (unavailable && !isCurrent) return toast(tr('offline.unavailable', { title: track.title }))
    if (isCurrent) playback.restart()
    else onPlay(index)
  }
  const pick = (shift: boolean): void => onSelect?.(index, shift)
  // Intent to play: a mouse resting ~150 ms on the row, or a finger starting to press it, pre-buffers the
  // start of the song, so the double-click / tap that follows plays almost instantly.
  const warmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const warmSoon = (delay: number): void => {
    if (selecting || unavailable || isCurrent) return
    if (warmTimer.current) clearTimeout(warmTimer.current)
    warmTimer.current = setTimeout(() => {
      warmTimer.current = null
      playback.warm(track.id)
    }, delay)
  }
  const warmCancel = (): void => {
    if (warmTimer.current) clearTimeout(warmTimer.current)
    warmTimer.current = null
  }
  useEffect(() => warmCancel, [])
  const quickQueue = (): void => {
    const undo = playback.addToQueue([track])
    toast(tr('tl.addedToQueue'), 'info', undo ? { action: { label: tr('tl.undo'), run: undo } } : undefined)
  }

  return (
    <div
      role="row"
      tabIndex={tabStop ? 0 : -1}
      data-index={index}
      aria-rowindex={rowIndex}
      style={offset === undefined ? undefined : { position: 'absolute', top: offset, left: 0, right: 0 }}
      aria-current={isCurrent || undefined}
      aria-selected={selecting ? Boolean(selected) : undefined}
      onPointerEnter={(e) => e.pointerType === 'mouse' && warmSoon(150)}
      onPointerLeave={warmCancel}
      onPointerDown={
        onLongPress
          ? (e) => {
              touched.current = e.pointerType === 'touch'
              swipe.down(e)
              if (e.pointerType !== 'mouse') warmSoon(80)
              swallowClick.current = false
              if (e.pointerType !== 'touch' || selecting) return
              cancelPress()
              press.current = {
                x: e.clientX,
                y: e.clientY,
                timer: setTimeout(() => {
                  press.current = null
                  swallowClick.current = true
                  onLongPress(index)
                }, 450)
              }
            }
          : (e) => {
              touched.current = e.pointerType === 'touch'
              swipe.down(e)
              if (e.pointerType !== 'mouse') warmSoon(80)
            }
      }
      onPointerMove={(e) => {
        if (swipe.move(e)) {
          warmCancel()
          swallowClick.current = true
        }
        if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > 8) cancelPress()
      }}
      onPointerUp={() => (cancelPress(), swipe.up())}
      onPointerCancel={() => (cancelPress(), warmCancel(), swipe.cancel())} // a scroll gesture cancels the press: not an intent to play
      draggable={dnd ? armed : undefined}
      onDragStart={
        dnd &&
        ((e) => {
          e.dataTransfer.effectAllowed = 'move'
          try {
            e.dataTransfer.setData('text/plain', track.title)
          } catch {
            /* some engines refuse setData; the drag still works */
          }
          dnd.start(index)
        })
      }
      onDragOver={
        dnd &&
        ((e) => {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          if (!over) setOver(true)
        })
      }
      onDragLeave={dnd && (() => setOver(false))}
      onDrop={
        dnd &&
        ((e) => {
          e.preventDefault()
          setOver(false)
          dnd.drop(index)
        })
      }
      onDragEnd={
        dnd &&
        (() => {
          setArmed(false)
          setOver(false)
          dnd.end()
        })
      }
      onDoubleClick={selecting ? undefined : (e) => !touched.current && !(e.target as Element).closest('button') && activate()}
      onClick={(e) => {
        if (swallowClick.current) {
          swallowClick.current = false
          return
        }
        if (onSelect && (selecting || e.ctrlKey || e.metaKey)) {
          pick(e.shiftKey)
          return
        }
        // Single tap plays on touch screens; desktop uses double-click like other players. What was pressed says which:
        // the click of a tap says 'mouse' in WebKit (bug 282988), or nothing. A second tap in a row is not a pause.
        if (e.detail < 2 && (touched.current || (e.nativeEvent as PointerEvent).pointerType === 'touch')) activate()
      }}
      onKeyDown={(e) => {
        if (selecting && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          pick(e.shiftKey)
        } else if (e.key === 'Enter' && e.target === e.currentTarget) activate()
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        // A touch long press selects the row (see onLongPress); the "more" button still opens the menu.
        if (onLongPress && touched.current) return
        open(e.clientX, e.clientY)
      }}
      className={cx(
        'tl-row group cursor-default text-[15px]',
        'hover:bg-white/[0.05] focus-visible:bg-white/[0.05]',
        unavailable && 'opacity-40',
        over && 'ring-1 ring-accent/60',
        selected && 'tl-picked'
      )}
    >
      <span aria-hidden className="tl-swipe">
        <ListEnd className="h-5 w-5" />
      </span>
      <div className={cx('relative flex items-center', showArt ? 'h-11 w-11 justify-center' : 'h-11 w-7 text-fg-muted tabular-nums')}>
        {showArt ? (
          <Artwork images={track.artwork} size={44} className="h-11 w-11" rounded="rounded-[10px]" />
        ) : (
          <span className={cx('text-sm whitespace-nowrap', typeof number === 'string' && 'text-xs', isCurrent || selecting ? 'invisible' : 'group-hover:invisible')}>{number}</span>
        )}
        {selecting ? (
          <span
            role="checkbox"
            aria-checked={Boolean(selected)}
            aria-label={tr('bk.row', { title: track.title })}
            className={cx(
              'absolute flex items-center justify-center rounded-[10px]',
              showArt ? 'inset-0' : 'h-7 w-7',
              selected ? 'bg-accent text-ink-950' : cx('ring-2 ring-white/70 ring-inset', showArt && 'bg-black/45')
            )}
          >
            {selected && <Check className={showArt ? 'h-6 w-6' : 'h-4 w-4'} strokeWidth={3} />}
          </span>
        ) : (
          <>
            {isCurrent && (
              <span className={cx('absolute inset-0 flex items-center justify-center rounded-[10px] group-hover:invisible', showArt && 'bg-black/60')}>
                <Equalizer paused={!isPlaying} />
              </span>
            )}
            <button
              type="button"
              aria-label={isCurrent && isPlaying ? tr('tl.pauseTrack', { title: track.title }) : tr('tl.playTrack', { title: track.title })}
              onClick={(e) => {
                e.stopPropagation()
                if (e.detail > 1) return
                if (isCurrent && isPlaying) playback.pause()
                else activate()
              }}
              className={cx('absolute inset-0 hidden items-center justify-center rounded-[10px] group-hover:flex', showArt ? 'bg-black/60 text-white' : 'text-fg')}
            >
              {isCurrent && isPlaying ? <Pause className="h-5 w-5" fill="currentColor" /> : <Play className="h-5 w-5" fill="currentColor" />}
            </button>
          </>
        )}
      </div>

      <div className="min-w-0">
        <p className={cx('truncate font-semibold', isCurrent ? 'text-accent' : 'text-fg')}>{track.title}</p>
        <div className="flex items-center gap-2 text-[13px] text-fg-muted">
          <p className="min-w-0 truncate">
            {avail === 'available' && (
              <ArrowDownToLine className="mr-1.5 inline h-3.5 w-3.5 -translate-y-px text-accent" aria-label={tr('offline.badge')} role="img" />
            )}
            {track.explicit && (
              <span className="mr-1.5 inline-flex h-4 items-center rounded-[4px] bg-white/15 px-1 text-[10px] font-bold text-fg/80">E</span>
            )}
            <ArtistLinks track={track} touched={touched} />
          </p>
          {by && (
            <span role="img" aria-label={tr('ed.addedBy', { name: by.name })} title={tr('ed.addedBy', { name: by.name })} className="flex shrink-0 items-center gap-1.5">
              <UserAvatar user={{ ...by, username: by.name }} size={16} className="h-4 w-4 text-[9px]" />
              <span className="tl-by max-w-32 truncate">{by.name}</span>
            </span>
          )}
        </div>
      </div>

      {showAlbum && (
        <div className="tl-album min-w-0">
          {track.album && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                go({ name: 'album', id: track.album!.id })
              }}
              className="block max-w-full truncate text-sm text-fg-muted hover:text-fg hover:underline"
            >
              {track.album.title}
            </button>
          )}
        </div>
      )}
      {showSound && <span className="tl-tempo text-sm text-fg-muted tabular-nums">{track.sound?.bpm ? tr('tl.bpm', { n: Math.round(track.sound.bpm) }) : ''}</span>}
      {showSound && (
        <span className="tl-energy">
          {track.sound?.energy !== undefined && (
            <span role="img" aria-label={tr('tl.energyOf', { n: track.sound.energy })} className="block h-1.5 overflow-hidden rounded-full bg-white/[0.12]">
              <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.max(3, track.sound.energy)}%` }} />
            </span>
          )}
        </span>
      )}

      <div className="flex items-center justify-end">
        {dnd && (
          <span
            aria-hidden
            title={tr('tl.drag')}
            onPointerDown={(e) => e.pointerType === 'mouse' && setArmed(true)}
            onPointerUp={() => setArmed(false)}
            className="hidden h-8 w-6 cursor-grab items-center justify-center text-fg-subtle opacity-0 transition group-hover:opacity-100 active:cursor-grabbing md:flex"
          >
            <GripVertical className="h-4 w-4" />
          </span>
        )}
        <button
          type="button"
          aria-label={tr('tl.addTrackToQueue', { title: track.title })}
          title={tr('tl.addToQueue')}
          onClick={(e) => {
            e.stopPropagation()
            quickQueue()
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          className="flex h-8 w-8 items-center justify-center rounded-full text-fg-muted opacity-0 transition group-hover:opacity-100 hover:bg-white/8 hover:text-fg focus:opacity-100 max-md:hidden"
        >
          <ListEnd className="h-[18px] w-[18px]" />
        </button>
        <span className={cx('transition group-hover:opacity-100 focus-within:opacity-100 max-md:hidden', !liked && 'opacity-0')}>
          <LikeButton trackId={track.id} serverValue={track.liked} />
        </span>
        <span className="w-12 text-right text-sm text-fg-muted tabular-nums">{formatTime(track.duration)}</span>
        <button
          type="button"
          aria-label={tr('tl.more', { title: track.title })}
          onClick={(e) => {
            e.stopPropagation()
            const r = e.currentTarget.getBoundingClientRect()
            open(r.right - 208, r.bottom + 4)
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          className="-mr-2 ml-1 flex h-9 w-9 items-center justify-center rounded-full text-fg-muted transition hover:bg-white/8 hover:text-fg"
        >
          <MoreHorizontal className="h-5 w-5" />
        </button>
      </div>
      {menu && <TrackMenu track={track} x={menu.x} y={menu.y} onClose={close} onRemove={onRemove && (() => onRemove(index))} />}
    </div>
  )
})

/**
 * Swipe a row to the right with a finger to queue its song: the row follows the finger and uncovers what will happen.
 * Written straight to the element, so the list does not repaint while it moves.
 */
const SWIPE_AT = 72
function useSwipeRight(done: () => void, enabled: boolean): { down(e: ReactPointerEvent): void; move(e: ReactPointerEvent): boolean; up(): void; cancel(): void } {
  const st = useRef<{ el: HTMLElement; x: number; y: number; dx: number; on: boolean } | null>(null)
  const doneRef = useRef(done)
  doneRef.current = done
  const settle = (): number => {
    const s = st.current
    st.current = null
    if (!s?.on) return 0
    s.el.removeAttribute('data-swiping')
    s.el.style.removeProperty('--swipe')
    return s.dx
  }
  return {
    down(e) {
      st.current = enabled && e.pointerType === 'touch' ? { el: e.currentTarget as HTMLElement, x: e.clientX, y: e.clientY, dx: 0, on: false } : null
    },
    move(e) {
      const s = st.current
      if (!s) return false
      const dx = e.clientX - s.x
      if (!s.on) {
        // The browser keeps vertical movements (touch-action: pan-y): only a clear sideways one starts it.
        if (dx < 12 || dx < Math.abs(e.clientY - s.y) * 1.5) return false
        s.on = true
        s.el.setPointerCapture?.(e.pointerId)
      }
      const before = s.dx
      s.dx = Math.max(0, dx - 12)
      if (before < SWIPE_AT && s.dx >= SWIPE_AT) navigator.vibrate?.(12)
      s.el.setAttribute('data-swiping', s.dx >= SWIPE_AT ? 'ready' : '')
      // Past the point that counts it gets heavier.
      s.el.style.setProperty('--swipe', `${s.dx <= SWIPE_AT ? s.dx : SWIPE_AT + (s.dx - SWIPE_AT) * 0.25}px`)
      return true
    },
    up() {
      if (settle() >= SWIPE_AT) doneRef.current()
    },
    cancel() {
      settle()
    }
  }
}

export function TrackList({
  tracks,
  context,
  showArt = true,
  showAlbum = true,
  header = true,
  onRemove,
  onMove,
  rowKeys,
  total,
  sortedBy,
  searchable = false,
  selectable,
  onRemoveMany,
  tools,
  playable = false,
  loadAll,
  numbers,
  addedBy = false
}: {
  tracks: Track[]
  context: QueueContext
  showArt?: boolean
  showAlbum?: boolean
  header?: boolean
  /** Editable playlist: remove the song at `index`. */
  onRemove?: (index: number) => void
  /** Editable playlist: move the song at `from` to `to` (desktop drag-and-drop). */
  onMove?: (from: number, to: number) => void
  /** Stable React keys per row (e.g. playlist entry ids, so the same song can appear twice). Default: id + index. */
  rowKeys?: readonly string[]
  /** Items on the server for paged lists (shown in the fast-scroll position bubble). */
  total?: number
  /** List is sorted by this field: the fast-scroll bubble shows the A–Z letter instead of the position. */
  sortedBy?: SortKey
  /** Shows a search field that filters the visible rows (accent/case-insensitive). */
  searchable?: boolean
  /** Multi-select + bulk actions bar. Default: on whenever the column header is shown. */
  selectable?: boolean
  /** Editable playlist: remove these rows (original-list items, in order). Resolves when done. */
  onRemoveMany?: (items: { index: number; track: Track }[]) => void | Promise<void>
  /** Extra control for the toolbar above the list. */
  tools?: ReactNode
  /** Play and shuffle at the start of the toolbar, for lists with no header of their own. */
  playable?: boolean
  /** Paged lists: fetches the whole list, so that filtering and the queue cover every song. */
  loadAll?: () => Promise<Track[]>
  /** 'album': the number column shows each song's place on the record instead of in the list. */
  numbers?: 'album'
  /** Playlist that several people fill: each song says who added it. */
  addedBy?: boolean
}): ReactNode {
  const tr = useT()
  const rootRef = useRef<HTMLDivElement>(null)
  const currentId = useNowTrack()?.id
  const nowCtx = useNowContext()
  const sameContext = nowCtx?.type === context.type && nowCtx?.id === context.id
  const isPlaying = useNowPlaying()
  const canSelect = (selectable ?? header) && tracks.length > 1
  // Tempo and energy have a column only where the server measured them.
  const showSound = useMemo(() => header && tracks.some((t) => t.sound?.energy !== undefined), [header, tracks])

  const [query, setQuery] = useState('')
  const [selecting, setSelecting] = useState(false)
  const [sel, setSel] = useState<SelectionState>({ selected: new Set(), anchor: null })
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [offlineOnly, setOfflineOnly] = useState(false)
  const available = useOffline((s) => s.available)
  const filtering = query.trim() !== '' || offlineOnly

  // `view` = indices into `tracks` that are shown; everything below works on the shown rows.
  const view = useMemo(() => shownIndices(tracks, query, offlineOnly, available), [tracks, query, offlineOnly, available])
  const viewTracks = useMemo(() => (filtering ? view.map((i) => tracks[i]!) : tracks), [filtering, view, tracks])
  const keyAt = useCallback((i: number): string => rowKeys?.[i] ?? `${tracks[i]!.id}:${i}`, [rowKeys, tracks])
  const viewKeys = useMemo(() => view.map(keyAt), [view, keyAt])
  const letterAt = useMemo(
    () => (sortedBy ? (i: number) => letterFor(viewTracks[i] ? sortText(viewTracks[i]!, sortedBy) : '') : undefined),
    [sortedBy, viewTracks]
  )

  const selectedViewIdx = useMemo(() => viewKeys.flatMap((k, vi) => (sel.selected.has(k) ? [vi] : [])), [viewKeys, sel.selected])
  const selectedTracks = useMemo(() => selectedViewIdx.map((vi) => viewTracks[vi]!), [selectedViewIdx, viewTracks])

  const exitSelect = useCallback((): void => {
    setSelecting(false)
    setSel({ selected: new Set(), anchor: null })
  }, [])
  useEffect(() => {
    if (!selecting) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !confirmRemove) exitSelect()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selecting, exitSelect, confirmRemove])
  // The list changed under the selection (e.g. rows removed): drop the keys that no longer exist.
  useEffect(() => {
    if (!selecting) return
    const all = new Set(tracks.map((_, i) => keyAt(i)))
    setSel((s) => (s.selected.size === 0 || [...s.selected].every((k) => all.has(k)) ? s : { ...s, selected: new Set([...s.selected].filter((k) => all.has(k))) }))
  }, [tracks, keyAt, selecting])

  const viewKeysRef = useRef(viewKeys)
  viewKeysRef.current = viewKeys
  const onSelect = useCallback((vi: number, shift: boolean): void => {
    setSelecting(true)
    setSel((s) => selectionClick(s, viewKeysRef.current[vi]!, viewKeysRef.current, shift))
  }, [])
  const onLongPress = useCallback((vi: number): void => {
    setSelecting(true)
    setSel({ selected: new Set([viewKeysRef.current[vi]!]), anchor: viewKeysRef.current[vi]! })
    try {
      navigator.vibrate?.(15)
    } catch {
      /* haptics are best-effort */
    }
  }, [])

  const viewRef = useRef(view)
  viewRef.current = view
  // Everything `onPlay` reads lives in a ref: a new identity would repaint every row.
  const playRef = useRef({ view, viewTracks, context, loadAll, query, offlineOnly })
  playRef.current = { view, viewTracks, context, loadAll, query, offlineOnly }
  const onPlay = useCallback((index: number): void => {
    const { view, viewTracks, context, loadAll, query, offlineOnly } = playRef.current
    const shownOf = (all: Track[]): number[] => shownIndices(all, query, offlineOnly, useOffline.getState().available)
    if (loadAll && playback.isRemote()) {
      // The other device only gets what is sent now, so the whole list is fetched first.
      const sendLoaded = (): void => void playback.playTracks(viewTracks, index, context)
      void loadAll().then((all) => {
        const shown = shownOf(all)
        // What was loaded is the start of the full list, so the song keeps its position there.
        const at = shown.indexOf(view[index]!)
        if (at < 0) return sendLoaded()
        void playback.playTracks(shown.map((i) => all[i]!), at, context)
      }, sendLoaded)
      return
    }
    void playback.playTracks(viewTracks, index, context)
    if (!loadAll) return
    void loadAll().then(
      (all) => {
        usePlayer.getState().extendContext(shownOf(all).map((i) => all[i]!), context)
      },
      () => undefined // the failure has already been reported by the loader
    )
  }, [])
  const shuffleAll = (): void => {
    const start = (all: Track[]): void => void playList(shownIndices(all, query, offlineOnly, available).map((i) => all[i]!), context, true)
    if (loadAll) void loadAll().then(start, () => undefined) // the failure has already been reported by the loader
    else start(tracks)
  }
  const fetchRest = (): void => void loadAll?.().catch(() => undefined)
  const removeRef = useRef(onRemove)
  removeRef.current = onRemove
  const removeAt = useCallback((vi: number) => removeRef.current?.(viewRef.current[vi]!), [])

  const dragFrom = useRef<number | null>(null)
  const moveRef = useRef(onMove)
  moveRef.current = onMove
  const hasMove = Boolean(onMove) && !filtering && !selecting
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dnd] = useState(() => ({
    start: (i: number) => {
      dragFrom.current = i
      setDragKey(viewKeysRef.current[i]!)
    },
    drop: (to: number) => {
      const from = dragFrom.current
      dragFrom.current = null
      setDragKey(null)
      if (from !== null && from !== to) moveRef.current?.(from, to)
    },
    end: () => {
      dragFrom.current = null
      setDragKey(null)
    }
  }))

  const manyDiscs = numbers === 'album' && tracks.some((t) => (t.discNumber ?? 1) > 1)
  // With only some songs numbered, a list position could repeat the number of another one.
  const numbered = numbers === 'album' && tracks.some((t) => t.trackNumber)
  const numberOf = (t: Track, vi: number): number | string => {
    if (!numbered) return vi + 1
    if (!t.trackNumber) return '–'
    return manyDiscs ? `${t.discNumber ?? 1}·${t.trackNumber}` : t.trackNumber
  }

  const rowsRef = useRef<HTMLDivElement>(null)
  const { start, end, before, after } = useVirtualRows({ count: view.length, rowHeight: TRACK_ROW_H, anchorRef: rowsRef })
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const focusAt = focusKey === null ? -1 : viewKeys.indexOf(focusKey)
  const dragAt = dragKey === null ? -1 : viewKeys.indexOf(dragKey)
  // The focused and the dragged row stay mounted out of view: removing them would lose focus or cut the drag.
  // Kept in index order, so React never has to move the node that has the focus.
  const drawn: number[] = []
  for (let i = start; i < end; i++) drawn.push(i)
  for (const i of new Set([focusAt, dragAt])) if (i >= 0 && (i < start || i >= end)) drawn.push(i)
  drawn.sort((a, b) => a - b)
  // Without focus, Tab enters on the first row in view (the window starts `overscan` rows earlier).
  const tabAt = focusAt >= 0 ? focusAt : start === 0 ? 0 : Math.min(start + 10, end - 1)

  const rowElement = (i: number): HTMLElement | null => rowsRef.current?.querySelector<HTMLElement>(`[data-index="${i}"]`) ?? null
  const pendingFocus = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (pendingFocus.current === null) return
    const row = rowElement(pendingFocus.current)
    pendingFocus.current = null
    if (row) reveal(row)
  })
  const focusRow = (i: number): void => {
    const row = rowElement(i)
    if (row) return reveal(row)
    pendingFocus.current = i
    setFocusKey(viewKeys[i]!)
  }
  const onRowsKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!NAV_KEYS.includes(e.key) || e.altKey || e.ctrlKey || e.metaKey) return
    // The row menu is a portal: its events bubble here but it is not inside a row.
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-index]')
    if (!row) return
    // Arrows also change the volume app-wide: useShortcuts skips events marked like this.
    e.preventDefault()
    const at = Number(row.dataset.index)
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? view.length - 1 : at + (e.key === 'ArrowDown' ? 1 : -1)
    // Past the edge the event goes on up: the page may move the focus out of the list.
    if (to < 0 || to >= view.length) return
    e.stopPropagation()
    focusRow(to)
  }
  const onRowsFocus = (e: FocusEvent<HTMLDivElement>): void => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-index]')
    if (row) setFocusKey(viewKeys[Number(row.dataset.index)] ?? null)
  }
  const onRowsBlur = (e: FocusEvent<HTMLDivElement>): void => {
    if (e.currentTarget.contains(e.relatedTarget)) return
    // The window losing focus keeps the row focused.
    if (e.relatedTarget === null && document.activeElement === e.target) return
    setFocusKey(null)
  }

  return (
    <div ref={rootRef} role="table" aria-label={tr('tl.tracks')} aria-rowcount={view.length + (header ? 1 : 0)}
      className="tl -mx-3"
      data-art={showArt || undefined}
      data-album={showAlbum || undefined}
      data-sound={showSound || undefined}
      data-grip={hasMove || undefined}
    >
      {/* One song has nothing to be looked for, sorted or picked. */}
      {header && tracks.length > 1 && (searchable || canSelect || tools) && (
        <ListToolbar
          searchable={searchable}
          extra={tools}
          lead={playable && <PlayPair disabled={view.length === 0} onPlay={() => onPlay(0)} onShuffle={shuffleAll} />}
          selectable={canSelect}
          query={query}
          onQuery={(q) => {
            setQuery(q)
            if (query.trim() === '' && q.trim() !== '') fetchRest()
          }}
          shown={view.length}
          total={tracks.length}
          selecting={selecting}
          onToggleSelect={() => (selecting ? exitSelect() : setSelecting(true))}
          offlineOnly={offlineOnly}
          onToggleOffline={() => {
            setOfflineOnly((v) => !v)
            if (!offlineOnly) fetchRest()
          }}
        />
      )}
      {header && (
        <div
          role="row"
          aria-rowindex={1}
          className="tl-row tl-head text-[13px] text-fg-muted max-md:sr-only"
        >
          <span className={showArt ? 'col-span-2' : undefined}>{showArt ? tr('tl.title') : '#'}</span>
          {!showArt && <span>{tr('tl.title')}</span>}
          {showAlbum && <span className="tl-album">{tr('tl.album')}</span>}
          {showSound && <span className="tl-tempo">{tr('tl.tempo')}</span>}
          {showSound && <span className="tl-energy">{tr('tl.energy')}</span>}
          <span className="pr-8 text-right">{tr('tl.duration')}</span>
        </div>
      )}
      {filtering && view.length === 0 && (
        <p className="px-3 py-10 text-center text-sm text-fg-muted">{offlineOnly && query.trim() === '' ? tr('offline.nothingToPlay') : tr('ts.noMatches', { q: query.trim() })}</p>
      )}
      <div ref={rowsRef} role="rowgroup" className="relative" onKeyDown={onRowsKeyDown} onFocus={onRowsFocus} onBlur={onRowsBlur}>
        <div key="before" role="presentation" style={{ height: before }} />
        {drawn.map((vi) => {
          const t = tracks[view[vi]!]!
          const isCurrent = t.id === currentId && (sameContext || context.type === 'search' || context.type === 'home')
          return (
            <TrackRow
              key={viewKeys[vi]}
              track={t}
              index={vi}
              number={numberOf(t, vi)}
              rowIndex={vi + (header ? 2 : 1)}
              offset={vi < start || vi >= end ? vi * TRACK_ROW_H : undefined}
              tabStop={vi === tabAt}
              showArt={showArt}
              showAlbum={showAlbum}
              showSound={showSound}
              showAddedBy={addedBy}
              isCurrent={isCurrent}
              isPlaying={isCurrent && isPlaying}
              onPlay={onPlay}
              onRemove={onRemove ? removeAt : undefined}
              dnd={hasMove ? dnd : undefined}
              selecting={selecting}
              selected={selecting && sel.selected.has(viewKeys[vi]!)}
              onSelect={canSelect ? onSelect : undefined}
              onLongPress={canSelect ? onLongPress : undefined}
            />
          )
        })}
        <div key="after" role="presentation" style={{ height: after }} />
      </div>
      <FastScroll anchorRef={rootRef} count={viewTracks.length} total={filtering ? undefined : total} letterAt={letterAt} />
      {selecting && (
        <BulkBar
          tracks={selectedTracks}
          allSelected={view.length > 0 && selectedViewIdx.length === view.length}
          onSelectAll={() => setSel((s) => toggleAll(s, viewKeys))}
          onClose={exitSelect}
          onPlay={() => void playback.playTracks(selectedTracks, 0, context)}
          onRemove={onRemoveMany ? () => selectedTracks.length > 0 && setConfirmRemove(true) : undefined}
        />
      )}
      {confirmRemove && onRemoveMany && (
        <ConfirmDialog
          title={tr('bk.removeQ', { count: selectedViewIdx.length })}
          message={tr('bk.removeMsg')}
          confirmLabel={tr('common.delete')}
          tone="danger"
          onClose={() => setConfirmRemove(false)}
          onConfirm={async () => {
            await onRemoveMany(selectedViewIdx.map((vi) => ({ index: view[vi]!, track: viewTracks[vi]! })))
            exitSelect()
          }}
        />
      )}
    </div>
  )
}

export { artistNames }
