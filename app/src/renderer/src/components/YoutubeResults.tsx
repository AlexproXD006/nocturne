import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BadgeCheck, Check, ExternalLink, Library, ListEnd, ListMusic, MoreHorizontal, MonitorPlay } from 'lucide-react'
import { api, playback } from '../services'
import { describeError, isAbort } from '../api/errors'
import type { Track, YoutubeResult } from '../api/types'
import { Artwork, ErrorState, Spinner, cx } from './common'
import { Menu, useMenu } from './Menu'
import { usePlaylistsEnabled } from './Playlists'
import { usePlaylistUi } from '../store/playlists'
import { useUi } from '../store/ui'
import { formatTime } from '../lib/format'
import { saveToLibrary, shareStreamed, trackFromYoutube, useYoutubeSaves } from '../lib/youtube'
import { useT } from '../i18n'

const ctxFor = (q: string): { type: 'search'; id: string; name: string } => ({ type: 'search', id: q, name: `“${q}”` })

function YoutubeRow({ r, onPlay }: { r: YoutubeResult; onPlay: () => void }): ReactNode {
  const tr = useT()
  const { menu, open, close } = useMenu()
  const playlists = usePlaylistsEnabled()
  const toast = useUi((s) => s.toast)
  const track = useMemo(() => trackFromYoutube(r), [r])
  const saved = useYoutubeSaves((s) => s.saved[r.id])
  const busy = useYoutubeSaves((s) => s.busy[r.id])
  const inLibrary = Boolean(r.inLibrary || saved)
  // Intent to play (mouse resting / finger pressing): the server resolves the video meanwhile (~2 s of
  // YouTube extraction) and the player buffers its start, so the tap that follows starts much sooner.
  const warmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const warmSoon = (delay: number): void => {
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
  const items = [
    ...(inLibrary ? [] : [{ label: tr('yt.addToLibrary'), icon: <Library />, onSelect: () => void saveToLibrary(track), disabled: busy !== undefined }]),
    ...(playlists ? [{ label: tr('tl.addToPlaylist'), icon: <ListMusic />, onSelect: () => usePlaylistUi.getState().openPicker([track]) }] : []),
    { label: tr('tl.addToQueue'), icon: <ListEnd />, onSelect: () => (playback.addToQueue([track]), toast(tr('tl.addedToQueue'))) },
    {
      label: tr('share.menu'),
      icon: <ExternalLink />,
      onSelect: () => shareStreamed(track)
    }
  ]
  return (
    <li className="group flex items-center gap-3 rounded-xl p-2 transition hover:bg-white/[0.07]" data-testid="yt-row" onContextMenu={(e) => (e.preventDefault(), open(e.clientX, e.clientY))}>
      <button
        type="button"
        aria-label={tr('yt.play', { title: r.title })}
        onClick={onPlay}
        onPointerEnter={(e) => e.pointerType === 'mouse' && warmSoon(120)}
        onPointerLeave={(e) => e.pointerType === 'mouse' && warmCancel()}
        onPointerDown={(e) => e.pointerType !== 'mouse' && warmSoon(60)}
        onPointerCancel={warmCancel}
        className="flex min-w-0 flex-1 items-center gap-3 text-left"
      >
        <Artwork images={track.artwork} size={48} className="h-12 w-12 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{r.title}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-fg-muted">
            <span className="truncate">{r.artist}</span>
            {r.isOfficial && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-white/[0.1] px-1.5 text-[11px] font-semibold" data-testid="yt-official">
                <BadgeCheck className="h-3 w-3" aria-hidden /> {tr('yt.official')}
              </span>
            )}
            {inLibrary && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-accent/20 px-1.5 text-[11px] font-semibold text-accent" data-testid="yt-in-library">
                <Check className="h-3 w-3" aria-hidden /> {tr('yt.inLibrary')}
              </span>
            )}
            {busy !== undefined && <span className="shrink-0 text-[11px]">{tr('yt.savingShort')}</span>}
          </span>
        </span>
        <span className="shrink-0 text-xs text-fg-muted tabular-nums">{formatTime(track.duration)}</span>
      </button>
      <button
        type="button"
        aria-label={tr('yt.more', { title: r.title })}
        onClick={(e) => {
          const b = e.currentTarget.getBoundingClientRect()
          open(b.left, b.bottom)
        }}
        className="shrink-0 rounded-full p-2 text-fg-muted hover:text-fg"
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {menu && <Menu x={menu.x} y={menu.y} items={items} onClose={close} />}
    </li>
  )
}

/** "En YouTube": search results streamed from YouTube (only mounted when the server and the user allow it). */
export function YoutubeResults({ query, limit = 20, heading = true }: { query: string; limit?: number; heading?: boolean }): ReactNode {
  const tr = useT()
  const [results, setResults] = useState<YoutubeResult[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const ctrl = new AbortController()
    setLoading(true)
    setError(null)
    api
      .youtubeSearch(query, { limit, signal: ctrl.signal })
      .then((r) => !ctrl.signal.aborted && setResults(r.results))
      .catch((err: unknown) => {
        if (!isAbort(err) && !ctrl.signal.aborted) setError(describeError(err))
      })
      .finally(() => !ctrl.signal.aborted && setLoading(false))
    return () => ctrl.abort()
  }, [query, limit, attempt])

  const play = async (index: number): Promise<void> => {
    const list = results ?? []
    const tracks: Track[] = list.map(trackFromYoutube)
    const picked = list[index]
    if (picked?.inLibrary) {
      // Already in the library: play that copy (offline-capable, original quality).
      try {
        tracks[index] = await api.track(picked.inLibrary)
      } catch {
        /* fall back to the stream */
      }
    }
    void playback.playTracks(tracks, index, ctxFor(query))
  }

  return (
    <section className="mb-8 max-w-3xl" data-testid="yt-section" aria-label={tr('yt.section')}>
      {heading && (
        <h2 className="mb-2 flex items-center gap-2 text-xl font-bold tracking-tight">
          <MonitorPlay className="h-5 w-5 text-fg-muted" aria-hidden /> {tr('yt.section')}
          {loading && <Spinner className="h-4 w-4" />}
        </h2>
      )}
      {error ? (
        <ErrorState message={error || tr('yt.error')} onRetry={() => setAttempt((n) => n + 1)} />
      ) : loading && !results ? (
        <p className={cx('py-6 text-sm text-fg-muted')} role="status">{tr('yt.searching')}</p>
      ) : results && results.length === 0 ? (
        <p className="py-6 text-sm text-fg-muted" data-testid="yt-empty">{tr('yt.empty')}</p>
      ) : (
        <ul>
          {(results ?? []).map((r, i) => (
            <YoutubeRow key={r.id} r={r} onPlay={() => void play(i)} />
          ))}
        </ul>
      )}
    </section>
  )
}

