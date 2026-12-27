import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Play, Shuffle } from 'lucide-react'
import type { Image, Track } from '../api/types'
import type { QueueContext } from '../player/queue'
import { playback } from '../services'
import { playList, playStartingNow } from '../lib/playAll'
import { useField } from '../hooks/useField'
import { Artwork, IconButton, Spinner, cx } from '../components/common'
import { TopBar } from '../components/Shell'
import { isRoot, useNav } from '../store/nav'
import { scrollMemory } from '../lib/scrollMemory'
import { useT } from '../i18n'

const RESTORE_TIMEOUT_MS = 5000
const USER_INPUT = ['pointerdown', 'wheel', 'touchstart', 'keydown'] as const

/**
 * Puts a history entry back where it was (back / forward) and starts new ones at the top. Returns the
 * ref that is true while still waiting for the content to be tall enough.
 */
function useScrollRestore(ref: RefObject<HTMLDivElement | null>, content: RefObject<HTMLDivElement | null>): RefObject<boolean> {
  const entryId = useNav((s) => s.entryId)
  const route = useNav((s) => s.route)
  const seen = useRef<{ entryId: number; view: string } | null>(null)
  const pending = useRef(false)
  useLayoutEffect(() => {
    const el = ref.current
    // Same entry with another route (`replace`) is a different view: it starts at the top.
    const view = JSON.stringify(route)
    if (seen.current?.entryId === entryId && seen.current.view !== view) scrollMemory.delete(entryId)
    seen.current = { entryId, view }
    if (!el) return
    const target = scrollMemory.get(entryId) ?? 0
    if (target <= 0) {
      el.scrollTop = 0
      return
    }
    let observer: ResizeObserver | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = (): void => {
      pending.current = false
      observer?.disconnect()
      clearTimeout(timer)
      for (const type of USER_INPUT) window.removeEventListener(type, stop, true)
    }
    const restore = (): void => {
      if (el.scrollHeight - el.clientHeight < target) return
      el.scrollTop = target
      stop()
    }
    pending.current = true
    for (const type of USER_INPUT) window.addEventListener(type, stop, { capture: true, passive: true })
    timer = setTimeout(stop, RESTORE_TIMEOUT_MS)
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(restore)
      if (content.current) observer.observe(content.current)
    }
    restore()
    return stop
  }, [ref, content, entryId, route])
  return pending
}

/**
 * Scrollable page. On phones a page below a section has a bar with the way back (and `actions` at its end); the
 * sections themselves, and every page on a computer, start with their own title. `header`: a bar that stays
 * (the search box). What sticks inside the page reads `--stick`, the height of whatever stays above it.
 */
export function Page({ children, header, actions }: { children: ReactNode; header?: ReactNode; actions?: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [solid, setSolid] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const entryId = useNav((s) => s.entryId)
  const restoring = useScrollRestore(ref, content)
  const root = useNav((s) => isRoot(s.route))
  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const top = e.currentTarget.scrollTop
        setSolid(top > 40)
        // While restoring, a clamped position must not overwrite the one being waited for.
        if (!restoring.current) scrollMemory.set(entryId, top)
      }}
      className={cx('page relative h-full overflow-y-auto overflow-x-hidden', header ? 'page-header' : !root && 'page-below')}
    >
      <TopBar solid={solid} below={!root} actions={actions}>
        {header}
      </TopBar>
      <div ref={content} className="page-body relative px-gutter pb-12">{children}</div>
    </div>
  )
}

/** Title of a page with what can be done with it at the end of the line. */
export function PageTitle({ children, actions }: { children: ReactNode; actions?: ReactNode }): ReactNode {
  return (
    <header className="flex min-h-12 items-center justify-between gap-4">
      <h1 className="title-page min-w-0 truncate">{children}</h1>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  )
}

export function PlayButtons({
  tracks,
  context,
  loadTracks,
  startNow = false,
  children
}: {
  tracks: Track[]
  context: QueueContext
  /** Paged lists: fetches the whole list; `tracks` is only what is loaded so far. */
  loadTracks?: () => Promise<Track[]>
  /** With `loadTracks`: plays `tracks` at once and completes the queue when the rest arrives. */
  startNow?: boolean
  children?: ReactNode
}): ReactNode {
  const tr = useT()
  const disabled = tracks.length === 0
  const [busy, setBusy] = useState<'play' | 'shuffle' | null>(null)
  const loading = useRef(false)

  const start = (mode: 'play' | 'shuffle'): void => {
    const shuffle = mode === 'shuffle'
    const run = (all: Track[]): void => void playList(all, context, shuffle)
    if (!loadTracks) return run(tracks)
    // Another device only gets what is sent now, so it waits for the whole list.
    if (startNow && !playback.isRemote()) {
      void playStartingNow(tracks, context, loadTracks, shuffle)
      return
    }
    if (loading.current) return
    loading.current = true
    setBusy(mode)
    void loadTracks()
      .then(run, () => undefined) // the failure has already been reported by the loader
      .finally(() => {
        loading.current = false
        setBusy(null)
      })
  }

  return (
    <div className="my-5 flex flex-wrap items-center gap-x-1.5 gap-y-3 sm:gap-x-2">
      <button
        type="button"
        aria-label={tr('page.play')}
        aria-busy={busy === 'play' || undefined}
        disabled={disabled || busy !== null}
        onClick={() => start('play')}
        className="play-dot h-14 w-14"
      >
        {busy === 'play' ? <Spinner className="h-6 w-6 text-black" /> : <Play className="is-play h-6 w-6" fill="currentColor" />}
      </button>
      <IconButton label={tr('page.shuffle')} size="lg" disabled={disabled || busy !== null} onClick={() => start('shuffle')}>
        {busy === 'shuffle' ? <Spinner className="h-6 w-6" /> : <Shuffle className="h-6 w-6" />}
      </IconButton>
      {children}
    </div>
  )
}

/** Longer names are set smaller, so they stay within a few lines without cutting words. */
const titleSize = (title: string): string => (title.length > 34 ? 'hero-s' : title.length > 18 ? 'hero-m' : 'hero-l')

/** Header shared by album / playlist / mix / artist pages: a field of the cover's colour, with the cover and the names. */
export function HeroHeader({
  images,
  kind,
  title,
  meta,
  round,
  fallback
}: {
  images: Image[] | undefined
  kind: string
  title: string
  meta: ReactNode
  round?: boolean
  /** Instead of the cover. */
  fallback?: ReactNode
}): ReactNode {
  const tr = useT()
  const field = useField(images)
  return (
    <header className="page-head field fade-up" style={field}>
      {fallback ?? <Artwork images={images} size={260} round={round} alt={tr('page.artwork', { title })} className="head-cover" rounded="rounded-[18px]" />}
      <div className="min-w-0 max-w-full flex-1">
        <p className="text-[15px] text-fg-muted">{kind}</p>
        <h1 className={`hero-title mt-1 ${titleSize(title)}`}>{title}</h1>
        <div className="mt-3 text-[15px] text-fg-muted">{meta}</div>
      </div>
    </header>
  )
}
