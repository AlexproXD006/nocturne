import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Clock, Play, Search as SearchIcon, X } from 'lucide-react'
import { api, playback, useConnectivity, useOffline, useSession } from '../services'
import { playTrackFrom } from '../player/playFrom'
import { parseSnippet } from '../lyrics/translation'
import { useUi } from '../store/ui'
import { ArrowDownToLine } from 'lucide-react'
import { searchStored } from '../lib/offline/localSearch'
import type { LyricsTextHit, SearchResults } from '../api/types'
import { describeError, isAbort } from '../api/errors'
import { readJson, writeJson } from '../lib/storage'
import { useNav } from '../store/nav'
import { CardGrid, Shelf } from '../components/cards'
import { Artwork, EmptyState, ErrorState, Spinner, cx } from '../components/common'
import { TrackList } from '../components/TrackList'
import { artistNames } from '../lib/format'
import { Page } from './Page'
import { YoutubeResults } from '../components/YoutubeResults'
import { useYoutubeAllowed } from '../lib/youtube'
import { useT, type MessageKey } from '../i18n'

type Filter = 'all' | 'tracks' | 'albums' | 'artists' | 'playlists' | 'lyrics' | 'youtube'
const FILTERS: { id: Filter; label: MessageKey }[] = [
  { id: 'all', label: 'search.all' },
  { id: 'tracks', label: 'search.songs' },
  { id: 'albums', label: 'search.albums' },
  { id: 'artists', label: 'search.artists' },
  { id: 'playlists', label: 'search.playlists' },
  { id: 'lyrics', label: 'search.lyrics' },
  { id: 'youtube', label: 'yt.filter' }
]
const RECENT_KEY = 'nocturne.recentSearches'

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  return v
}

export function SearchPage({ initial }: { initial?: string }): ReactNode {
  const tr = useT()
  const [query, setQuery] = useState(initial ?? '')
  const [filter, setFilter] = useState<Filter>('all')
  const [results, setResults] = useState<SearchResults | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const ytAllowed = useYoutubeAllowed()
  const lyricsCap = useSession((s) => s.server?.capabilities?.lyricsSearchByText === true)
  const [hits, setHits] = useState<LyricsTextHit[] | null>(null)
  const [hitsError, setHitsError] = useState(false)
  const [recent, setRecent] = useState<string[]>(() => readJson<string[]>(RECENT_KEY, [], (v): v is string[] => Array.isArray(v)))
  const debounced = useDebounced(query.trim(), 250)
  const replace = useNav((s) => s.replace)
  const online = useConnectivity((s) => s.online)
  const stored = useOffline((s) => s.tracks)
  const available = useOffline((s) => s.available)
  const [offlineOnly, setOfflineOnly] = useState(false)
  // Offline (or with the filter on) the results come from what is stored on this device.
  const local = useMemo<SearchResults | null>(
    () =>
      debounced && (!online || offlineOnly)
        ? { tracks: searchStored(Object.values(stored).filter((x) => x.id in available), debounced), albums: [], artists: [], playlists: [] }
        : null,
    [debounced, online, offlineOnly, stored, available]
  )

  useEffect(() => {
    if (!debounced || !online) {
      if (!debounced) {
        setResults(null)
        setError(null)
      }
      return
    }
    const ctrl = new AbortController()
    setLoading(true)
    setError(null)
    api
      .search(debounced, { limit: 30, signal: ctrl.signal })
      .then((r) => {
        setResults(r)
        setHits(lyricsCap ? (r.lyrics ?? null) : null)
        setHitsError(false)
        if (lyricsCap && !r.lyrics) {
          api.searchLyricsText(debounced, { limit: 20, signal: ctrl.signal }).then(
            (h) => {
              if (!ctrl.signal.aborted) setHits(h)
            },
            () => {
              if (!ctrl.signal.aborted) setHitsError(true)
            }
          )
        }
        replace({ name: 'search', q: debounced })
        const next = [debounced, ...recent.filter((x) => x.toLowerCase() !== debounced.toLowerCase())].slice(0, 8)
        setRecent(next)
        writeJson(RECENT_KEY, next)
      })
      .catch((err: unknown) => {
        if (!isAbort(err) && !ctrl.signal.aborted) setError(describeError(err))
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false)
      })
    return () => ctrl.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced, online, lyricsCap])

  const header = (
    <div className="relative max-w-md">
      <SearchIcon className="pointer-events-none absolute top-1/2 left-3.5 h-[18px] w-[18px] -translate-y-1/2 text-fg-muted" />
      <input
        id="search-input"
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={tr('search.placeholder')}
        aria-label={tr('search.label')}
        type="search"
        spellCheck={false}
        className="h-11 w-full rounded-full border border-transparent bg-ink-800 pr-10 pl-11 text-sm outline-none transition placeholder:text-fg-subtle focus:border-white/20 focus:bg-ink-700 [&::-webkit-search-cancel-button]:hidden"
      />
      {query && (
        <button aria-label={tr('search.clear')} onClick={() => setQuery('')} className="absolute top-1/2 right-2 -translate-y-1/2 rounded-full p-1.5 text-fg-muted hover:text-fg">
          <X className="h-4 w-4" />
        </button>
      )}
    </div>
  )

  return (
    <Page header={header}>
      {!debounced && (
        <section className="fade-up">
          {recent.length > 0 ? (
            <>
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-xl font-bold tracking-tight">{tr('search.recent')}</h2>
                <button
                  className="text-sm text-fg-muted hover:text-fg"
                  onClick={() => {
                    setRecent([])
                    writeJson(RECENT_KEY, [])
                  }}
                >
                  {tr('search.clearRecent')}
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {recent.map((r) => (
                  <button key={r} onClick={() => setQuery(r)} className="inline-flex items-center gap-2 rounded-full bg-white/[0.07] px-4 py-2 text-sm hover:bg-white/[0.12]">
                    <Clock className="h-3.5 w-3.5 text-fg-muted" /> {r}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <EmptyState icon={<SearchIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('search.emptyTitle')} hint={tr('search.emptyHint')} />
          )}
        </section>
      )}

      {debounced && (
        <>
          <div className="hide-scrollbar -mx-4 mt-1 mb-6 flex gap-2 overflow-x-auto px-4 md:mx-0 md:px-0" role="tablist">
            {FILTERS.filter((f) => (f.id !== 'lyrics' || lyricsCap) && (f.id !== 'youtube' || ytAllowed)).map((f) => (
              <button
                key={f.id}
                role="tab"
                aria-selected={filter === f.id}
                onClick={() => setFilter(f.id)}
                className={cx('shrink-0 rounded-full px-4 py-1.5 text-sm font-medium transition', filter === f.id ? 'bg-fg text-ink-950' : 'bg-white/[0.07] text-fg hover:bg-white/[0.12]')}
              >
                {tr(f.label)}
              </button>
            ))}
            <button
              type="button"
              aria-pressed={offlineOnly}
              onClick={() => setOfflineOnly((v) => !v)}
              className={cx('inline-flex shrink-0 items-center gap-1.5 rounded-full px-4 py-1.5 text-sm font-medium transition', offlineOnly ? 'bg-accent text-ink-950' : 'bg-white/[0.07] text-fg hover:bg-white/[0.12]')}
            >
              <ArrowDownToLine className="h-3.5 w-3.5" /> {tr('offline.filter')}
            </button>
            {loading && online && <Spinner className="ml-2 h-5 w-5 self-center" />}
          </div>
          {error && online && !offlineOnly && <ErrorState message={error} />}
          {(local ?? results) && filter !== 'youtube' && <Results results={(local ?? results)!} hits={local ? null : hits} hitsError={!local && hitsError} filter={filter === 'lyrics' && !lyricsCap ? 'all' : filter} setFilter={setFilter} query={debounced} />}
          {ytAllowed && online && !offlineOnly && (filter === 'youtube' || filter === 'all') && <YoutubeResults query={debounced} limit={filter === 'youtube' ? 25 : 8} />}
        </>
      )}
    </Page>
  )
}

/** One "in the lyrics" hit: the matched words are highlighted, always rendered as text. */
export function LyricsHitRow({ hit, query }: { hit: LyricsTextHit; query: string }): ReactNode {
  const tr = useT()
  const play = (): void => {
    void playTrackFrom(hit.track, hit.lineStart, { type: 'search', id: query, name: `“${query}”` })
    const ui = useUi.getState()
    if (ui.panel !== 'lyrics') ui.togglePanel('lyrics')
  }
  return (
    <li>
      <button
        type="button"
        data-testid="lyrics-hit"
        aria-label={tr('search.lyricsPlay', { title: hit.track.title })}
        onClick={play}
        className="flex w-full items-center gap-3 rounded-xl p-2 text-left transition hover:bg-white/[0.07] active:scale-[0.99]"
      >
        <Artwork images={hit.track.artwork} size={48} className="h-12 w-12 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{hit.track.title}</span>
          <span className="block truncate text-[13px] text-fg-muted">{artistNames(hit.track.artists)}</span>
          <span className="mt-0.5 block text-[13px] leading-snug text-fg-muted" data-testid="lyrics-hit-snippet">
            {parseSnippet(hit.snippet).map((p, i) =>
              p.hit ? (
                <mark key={i} className="rounded bg-accent/25 px-0.5 font-semibold text-fg">
                  {p.text}
                </mark>
              ) : (
                <span key={i}>{p.text}</span>
              )
            )}
          </span>
        </span>
        <Play className="h-4 w-4 shrink-0 text-fg-muted" aria-hidden />
      </button>
    </li>
  )
}

function Results({
  results,
  hits,
  hitsError,
  filter,
  setFilter,
  query
}: {
  results: SearchResults
  hits: LyricsTextHit[] | null
  hitsError: boolean
  filter: Filter
  setFilter: (f: Filter) => void
  query: string
}): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const playTracks = playback.playTracks
  const ctx = useMemo(() => ({ type: 'search' as const, id: query, name: `“${query}”` }), [query])
  const albums = results.albums.map((item) => ({ kind: 'album' as const, item }))
  const artists = results.artists.map((item) => ({ kind: 'artist' as const, item }))
  const playlists = results.playlists.map((item) => ({ kind: 'playlist' as const, item }))
  const empty = !results.tracks.length && !albums.length && !artists.length && !playlists.length && !(hits?.length)

  if (empty) return <EmptyState icon={<SearchIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('search.noResults', { query })} hint={tr('search.noResultsHint')} />

  if (filter === 'lyrics') {
    return hitsError ? (
      <ErrorState message={tr('search.lyricsError')} />
    ) : hits?.length ? (
      <ul className="fade-up max-w-3xl">{hits.map((h, i) => <LyricsHitRow key={`${h.track.id}:${i}`} hit={h} query={query} />)}</ul>
    ) : (
      <EmptyState icon={<SearchIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('search.noResults', { query })} hint={tr('search.noResultsHint')} />
    )
  }
  if (filter === 'tracks') return <TrackList tracks={results.tracks} context={ctx} />
  if (filter === 'albums') return <CardGrid cards={albums} />
  if (filter === 'artists') return <CardGrid cards={artists} />
  if (filter === 'playlists') return <CardGrid cards={playlists} />

  const top = results.artists[0] ?? null
  const topTrack = results.tracks[0] ?? null
  return (
    <div className="fade-up">
      <div className="mb-8 grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {(top || topTrack) && (
          <section>
            <h2 className="mb-3 text-xl font-bold tracking-tight">{tr('search.topResult')}</h2>
            <div
              role="link"
              tabIndex={0}
              onClick={() => (top ? go({ name: 'artist', id: top.id }) : topTrack?.album && go({ name: 'album', id: topTrack.album.id }))}
              className="group relative cursor-pointer rounded-2xl bg-white/[0.05] p-5 transition hover:bg-white/[0.09]"
            >
              <Artwork images={top ? top.artwork : topTrack!.artwork} size={120} round={Boolean(top)} className="mb-4 h-24 w-24 shadow-xl shadow-black/40" />
              <p className="truncate text-3xl font-extrabold tracking-tight">{top ? top.name : topTrack!.title}</p>
              <p className="mt-1 text-sm text-fg-muted">{top ? tr('search.artistKind') : tr('search.songKind', { artists: artistNames(topTrack!.artists) })}</p>
              {!top && topTrack && (
                <button
                  aria-label={tr('card.play', { title: topTrack.title })}
                  onClick={(e) => {
                    e.stopPropagation()
                    void playTracks(results.tracks, 0, ctx)
                  }}
                  className="absolute right-5 bottom-5 flex h-12 w-12 items-center justify-center rounded-full bg-accent text-ink-950 opacity-0 shadow-xl transition group-hover:opacity-100"
                >
                  <Play className="ml-0.5 h-5 w-5" fill="currentColor" />
                </button>
              )}
            </div>
          </section>
        )}
        {results.tracks.length > 0 && (
          <section className="min-w-0">
            <h2 className="mb-3 text-xl font-bold tracking-tight">{tr('search.songs')}</h2>
            <TrackList tracks={results.tracks.slice(0, 5)} context={ctx} header={false} showAlbum={false} />
          </section>
        )}
      </div>
      {hits && hits.length > 0 && (
        <section className="mb-8 max-w-3xl" data-testid="lyrics-hits">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-xl font-bold tracking-tight">{tr('search.lyrics')}</h2>
            {hits.length > 4 && (
              <button type="button" onClick={() => setFilter('lyrics')} className="text-sm text-fg-muted hover:text-fg">
                {tr('search.seeAll')}
              </button>
            )}
          </div>
          <ul>{hits.slice(0, 4).map((h, i) => <LyricsHitRow key={`${h.track.id}:${i}`} hit={h} query={query} />)}</ul>
        </section>
      )}
      <Shelf title={tr('search.artists')} cards={artists} />
      <Shelf title={tr('search.albums')} cards={albums} />
      <Shelf title={tr('search.playlists')} cards={playlists} />
    </div>
  )
}
