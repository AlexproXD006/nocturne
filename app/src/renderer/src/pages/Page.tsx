import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Play, Shuffle } from 'lucide-react'
import type { Image, Track } from '../api/types'
import type { QueueContext } from '../player/queue'
import { playback } from '../services'
import { playList, playStartingNow } from '../lib/playAll'
import { useAccent } from '../hooks/useAccent'
import { pickImage } from '../lib/url'
import { rgbString } from '../lib/color'
import { Artwork, IconButton, Spinner, cx } from '../components/common'
import { TopBar } from '../components/Shell'
import { useNav } from '../store/nav'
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

/** Scrollable page with a top bar that turns solid once content scrolls under it. */
export function Page({ children, header, tint }: { children: ReactNode; header?: ReactNode; tint?: string }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [solid, setSolid] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const entryId = useNav((s) => s.entryId)
  const restoring = useScrollRestore(ref, content)
  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const top = e.currentTarget.scrollTop
        setSolid(top > 40)
        // While restoring, a clamped position must not overwrite the one being waited for.
        if (!restoring.current) scrollMemory.set(entryId, top)
      }}
      className="relative h-full overflow-y-auto overflow-x-hidden"
    >
      {tint && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-[420px] transition-colors duration-700"
          style={{ background: `linear-gradient(180deg, ${tint}, transparent)` }}
        />
      )}
      <TopBar solid={solid}>{header}</TopBar>
      <div ref={content} className="relative px-4 pb-10 md:px-6">{children}</div>
    </div>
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
    <div className="my-6 flex flex-wrap items-center gap-x-1.5 gap-y-3 sm:gap-3">
      <button
        type="button"
        aria-label={tr('page.play')}
        aria-busy={busy === 'play' || undefined}
        disabled={disabled || busy !== null}
        onClick={() => start('play')}
        className="shrink-0 flex h-14 w-14 items-center justify-center rounded-full bg-accent text-ink-950 shadow-lg shadow-black/40 transition hover:scale-105 active:scale-95 disabled:opacity-40"
      >
        {busy === 'play' ? <Spinner className="h-6 w-6 text-ink-950" /> : <Play className="h-6 w-6" fill="currentColor" />}
      </button>
      <IconButton label={tr('page.shuffle')} size="lg" disabled={disabled || busy !== null} onClick={() => start('shuffle')}>
        {busy === 'shuffle' ? <Spinner className="h-6 w-6" /> : <Shuffle className="h-6 w-6" />}
      </IconButton>
      {children}
    </div>
  )
}

/** Big header shared by album / playlist / artist pages. */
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
  fallback?: ReactNode
}): ReactNode {
  const tr = useT()
  return (
    <header className="fade-up flex flex-col items-center gap-6 pt-2 text-center md:flex-row md:items-end md:text-left">
      {fallback ?? (
        <Artwork images={images} size={260} round={round} alt={tr('page.artwork', { title })} className="h-48 w-48 shrink-0 shadow-2xl shadow-black/60 md:h-56 md:w-56" />
      )}
      <div className="min-w-0 max-w-full">
        <p className="text-xs font-semibold tracking-wide uppercase">{kind}</p>
        <h1
          className={cx(
            // break-words (not "anywhere") so words only split when a single word cannot fit.
            'mt-2 font-extrabold tracking-tight break-words',
            // Imported titles can run to 100+ characters, and next to the cover on a tablet the text
            // column is narrow: step the size down so they stay a few lines without mid-word breaks.
            title.length > 64
              ? 'text-2xl md:text-3xl lg:text-4xl'
              : title.length > 32
                ? 'text-3xl md:text-4xl lg:text-5xl'
                : 'text-4xl md:text-5xl lg:text-7xl'
          )}
        >
          {title}
        </h1>
        <div className="mt-4 text-sm text-fg/80">{meta}</div>
      </div>
    </header>
  )
}

export function useTint(images: Image[] | undefined): string {
  const accent = useAccent(pickImage(images, 120))
  return rgbString(accent, 0.32)
}
