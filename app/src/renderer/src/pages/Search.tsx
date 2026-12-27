import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react'
import { Clock, Play, Search as SearchIcon, X } from 'lucide-react'
import { api, playback, useConnectivity, useOffline, useSession } from '../services'
import { playTrackFrom } from '../player/playFrom'
import { parseSnippet } from '../lyrics/translation'
import { useUi } from '../store/ui'
import { ArrowDownToLine } from 'lucide-react'
import { searchStored } from '../lib/offline/localSearch'
import type { LyricsTextHit, SearchResults, Track } from '../api/types'
import { describeError, isAbort } from '../api/errors'
import { readJson, writeJson } from '../lib/storage'
import { useField } from '../hooks/useField'
import { useResource } from '../hooks/useResource'
import { useNav } from '../store/nav'
import { CardGrid, Shelf, playCollection, type CardItem } from '../components/cards'
import { Artwork, EmptyState, ErrorState, Spinner, cx } from '../components/common'
import { SmartMark } from '../components/SmartMark'
import { TrackList } from '../components/TrackList'
import { artistNames } from '../lib/format'
import { GenreGrid } from './Library'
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
const SONG_ROW = '[role="row"][data-index]'
const FIRST_ROW = '[role="row"][data-index="0"]'
/** Clicks on these do something with a result, so the query is worth remembering. */
const RESULT_ACTIONS = `[role="link"], [data-result], ${SONG_ROW} button, [data-testid="yt-row"] button`

type Best = { kind: 'track'; item: Track } | CardItem

const cardsOf = (results: SearchResults): CardItem[] => [
  ...results.artists.map((item) => ({ kind: 'artist' as const, item })),
  ...results.albums.map((item) => ({ kind: 'album' as const, item })),
  ...results.playlists.map((item) => ({ kind: 'playlist' as const, item }))
]

/** What Enter plays and "Top result" shows. */
function bestResult(results: SearchResults): Best | null {
  const { top } = results
  if (top === null) return null
  if (top?.kind === 'track') {
    const item = results.tracks.find((x) => x.id === top.id)
    if (item) return { kind: 'track', item }
  } else if (top) {
    const card = cardsOf(results).find((c) => c.kind === top.kind && c.item.id === top.id)
    if (card) return card
  }
  // Older servers send no `top`: the first artist, else the first song.
  if (results.artists[0]) return { kind: 'artist', item: results.artists[0] }
  return results.tracks[0] ? { kind: 'track', item: results.tracks[0] } : null
}

const searchContext = (query: string): { type: 'search'; id: string; name: string } => ({ type: 'search', id: query, name: `“${query}”` })

/** A song plays with the other results behind it; anything else plays from its start. */
function playBest(results: SearchResults, query: string): void {
  const best = bestResult(results)
  if (!best) return
  if (best.kind !== 'track') void playCollection(best)
  else void playback.playTracks([best.item, ...results.tracks.filter((x) => x.id !== best.item.id)], 0, searchContext(query))
}

/** What Enter plays with a filter on: the first thing it shows. Nothing for lyrics and YouTube (handled apart). */
function playFiltered(results: SearchResults, filter: Filter, query: string): void {
  if (filter === 'all') return playBest(results, query)
  if (filter === 'tracks') {
    if (results.tracks.length) void playback.playTracks(results.tracks, 0, searchContext(query))
    return
  }
  const card = cardsOf(results).find((c) => `${c.kind}s` === filter)
  if (card) void playCollection(card)
}

/** Plays from the matched line, with the lyrics open. */
function playHit(hit: LyricsTextHit, query: string): void {
  void playTrackFrom(hit.track, hit.lineStart, searchContext(query))
  const ui = useUi.getState()
  if (ui.panel !== 'lyrics') ui.togglePanel('lyrics')
}

/** `value` once it has been still for `ms`; `flush` skips the wait. */
function useDebounced<T>(value: T, ms: number): [T, (now: T) => void] {
  const [v, setV] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  const flush = useCallback((now: T) => setV(() => now), [])
  return [v, flush]
}

export function SearchPage({ initial }: { initial?: string }): ReactNode {
  const tr = useT()
  const [query, setQuery] = useState(initial ?? '')
  const [filter, setFilter] = useState<Filter>('all')
  // The last answer stays on screen until the next one arrives, so it keeps its own query.
  const [shown, setShown] = useState<{ query: string; data: SearchResults } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const ytAllowed = useYoutubeAllowed()
  const lyricsCap = useSession((s) => s.server?.capabilities?.lyricsSearchByText === true)
  const [hits, setHits] = useState<LyricsTextHit[] | null>(null)
  const [hitsError, setHitsError] = useState(false)
  // The lyrics can arrive after the rest, so they also say which query they answer.
  const [hitsQuery, setHitsQuery] = useState<string | null>(null)
  const [recent, setRecent] = useState<string[]>(() => readJson<string[]>(RECENT_KEY, [], (v): v is string[] => Array.isArray(v)))
  const [debounced, flush] = useDebounced(query.trim(), 120)
  // Each YouTube search is expensive: it waits for a longer pause.
  const [ytQuery, flushYoutube] = useDebounced(query.trim(), 450)
  const [attempt, setAttempt] = useState(0)
  /** Query waiting for its results to be played (Enter). */
  const pendingPlay = useRef<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const replace = useNav((s) => s.replace)
  const online = useConnectivity((s) => s.online)
  // Something to start from before typing.
  const genres = useResource(online && !debounced ? 'library:genres' : null, (signal) => api.libraryGenres(signal))
  const stored = useOffline((s) => s.tracks)
  const available = useOffline((s) => s.available)
  const [offlineOnly, setOfflineOnly] = useState(false)
  // Offline (or with the filter on) the results come from what is stored on this device.
  const storedTracks = useMemo(() => Object.values(stored).filter((x) => x.id in available), [stored, available])
  const fromDevice = !online || offlineOnly
  const local = useMemo<SearchResults | null>(
    () => (debounced && fromDevice ? { tracks: searchStored(storedTracks, debounced), albums: [], artists: [], playlists: [] } : null),
    [debounced, fromDevice, storedTracks]
  )
  const view = local ? { query: debounced, data: local } : shown

  useEffect(() => {
    if (!debounced || !online) {
      setLoading(false)
      if (!debounced) {
        setShown(null)
        setHits(null)
        setHitsQuery(null)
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
        if (ctrl.signal.aborted) return
        setShown({ query: debounced, data: r })
        if (!lyricsCap || r.lyrics) {
          setHits(lyricsCap ? r.lyrics! : null)
          setHitsQuery(debounced)
        }
        setHitsError(false)
        if (lyricsCap && !r.lyrics) {
          api.searchLyricsText(debounced, { limit: 20, signal: ctrl.signal }).then(
            (h) => {
              if (ctrl.signal.aborted) return
              setHits(h)
              setHitsQuery(debounced)
            },
            () => {
              if (ctrl.signal.aborted) return
              setHits(null)
              setHitsError(true)
              setHitsQuery(debounced)
            }
          )
        }
        replace({ name: 'search', q: debounced })
      })
      .catch((err: unknown) => {
        if (isAbort(err) || ctrl.signal.aborted) return
        pendingPlay.current = null
        setError(describeError(err))
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false)
      })
    return () => ctrl.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced, online, lyricsCap, attempt])

  const activeFilter: Filter = filter === 'lyrics' && !lyricsCap ? 'all' : filter

  /** Plays what the filter shows for `q`. False while that is still on its way. */
  const playShown = (q: string): boolean => {
    if (view?.query !== q) return false
    if (activeFilter === 'lyrics' && !local) {
      if (hitsQuery !== q) return false
      if (hits?.[0]) playHit(hits[0], q)
    } else playFiltered(view.data, activeFilter, q)
    return true
  }

  useEffect(() => {
    const q = pendingPlay.current
    if (q && playShown(q)) pendingPlay.current = null
  }, [view?.query, view?.data, hitsQuery])

  const saveRecent = (next: string[]): void => {
    setRecent(next)
    writeJson(RECENT_KEY, next)
  }
  const forget = (q: string): void => saveRecent(recent.filter((x) => x.toLowerCase() !== q.toLowerCase()))
  const remember = (q: string): void => saveRecent([q, ...recent.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8))

  const changeQuery = (next: string): void => {
    if (next.trim() !== pendingPlay.current) pendingPlay.current = null
    setQuery(next)
  }

  const onEnter = (): void => {
    const q = query.trim()
    if (!q) return
    remember(q)
    flush(q)
    flushYoutube(q)
    pendingPlay.current = null
    // On YouTube, Enter only searches.
    if (activeFilter !== 'youtube') {
      if (playShown(q)) return
      pendingPlay.current = q
    }
    if (error && debounced === q) setAttempt((n) => n + 1)
  }

  const onInputKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing) return // Enter and Escape belong to the input method
    if (e.key === 'Enter') {
      e.preventDefault()
      onEnter()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      resultsRef.current?.querySelector<HTMLElement>(FIRST_ROW)?.focus()
    } else if (e.key === 'Escape') {
      // Also stops the browser's own clearing of search fields.
      e.preventDefault()
      if (query) changeQuery('')
    }
  }

  const onResultsKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowUp' || e.target !== resultsRef.current?.querySelector(FIRST_ROW)) return
    e.preventDefault()
    e.stopPropagation() // not the volume shortcut
    inputRef.current?.focus()
  }

  // Rows are played by double click, Enter or a tap; everything else by a click. The click of a tap is not marked as one in WebKit.
  const touched = useRef(false)
  const noteAction = (e: SyntheticEvent): void => {
    const el = e.target as Element
    const row = el.closest(SONG_ROW)
    const acted =
      e.type === 'click'
        ? el.closest(RESULT_ACTIONS) || (row && (touched.current || (e.nativeEvent as PointerEvent).pointerType === 'touch'))
        : e.type === 'dblclick'
          ? row
          : (e as KeyboardEvent).key === 'Enter' && (row === el || el.getAttribute('role') === 'link')
    if (acted) remember(view?.query ?? debounced)
  }

  const header = (
    <div className="relative max-w-xl">
      <SearchIcon className="pointer-events-none absolute top-1/2 left-4 h-5 w-5 -translate-y-1/2 text-fg-muted" />
      <input
        ref={inputRef}
        id="search-input"
        autoFocus
        value={query}
        onChange={(e) => changeQuery(e.target.value)}
        onKeyDown={onInputKey}
        placeholder={tr('search.placeholder')}
        aria-label={tr('search.label')}
        type="search"
        spellCheck={false}
        className="search-box"
      />
      {query && (
        <button aria-label={tr('search.clear')} onClick={() => changeQuery('')} className="absolute top-0 right-0 flex h-12 w-12 items-center justify-center rounded-full text-fg-muted hover:text-fg">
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
              <div className="mb-4 flex items-center justify-between">
                <h2 className="title-section">{tr('search.recent')}</h2>
                <button className="-my-2 inline-flex h-11 min-w-11 items-center justify-end text-sm text-fg-muted hover:text-fg" onClick={() => saveRecent([])}>
                  {tr('search.clearRecent')}
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {recent.map((r) => (
                  <div key={r} className="inline-flex items-center rounded-full bg-white/[0.07] text-sm">
                    <button onClick={() => changeQuery(r)} className="inline-flex h-11 items-center gap-2 rounded-full pr-1 pl-4 hover:bg-white/[0.05]">
                      <Clock className="h-3.5 w-3.5 text-fg-muted" /> {r}
                    </button>
                    <button
                      type="button"
                      aria-label={tr('search.removeRecent', { query: r })}
                      onClick={() => forget(r)}
                      className="flex h-11 w-11 items-center justify-center rounded-full text-fg-muted hover:bg-white/[0.08] hover:text-fg"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            </>
          ) : (
            !genres.data?.items.length && <EmptyState icon={<SearchIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('search.emptyTitle')} hint={tr('search.emptyHint')} />
          )}
          {(genres.data?.items.length ?? 0) > 0 && (
            <div className={recent.length > 0 ? 'page-section' : 'mt-2'}>
              <h2 className="title-section mb-4">{tr('search.browse')}</h2>
              <GenreGrid genres={genres.data!.items} />
            </div>
          )}
        </section>
      )}

      {debounced && (
        <>
          <div className="chips mt-1 mb-6" role="tablist">
            {FILTERS.filter((f) => (f.id !== 'lyrics' || lyricsCap) && (f.id !== 'youtube' || ytAllowed)).map((f) => (
              <button
                key={f.id}
                role="tab"
                aria-selected={filter === f.id}
                onClick={() => setFilter(f.id)}
                className="chip"
              >
                {tr(f.label)}
              </button>
            ))}
            <button
              type="button"
              aria-pressed={offlineOnly}
              onClick={() => setOfflineOnly((v) => !v)}
              className="chip"
            >
              <ArrowDownToLine /> {tr('offline.filter')}
            </button>
            {loading && online && <Spinner className="ml-2 h-5 w-5 self-center" />}
          </div>
          {error && online && !offlineOnly && <ErrorState message={error} />}
          <div ref={resultsRef} onKeyDown={onResultsKey} onPointerDownCapture={(e) => (touched.current = e.pointerType === 'touch')} onClickCapture={noteAction} onDoubleClickCapture={noteAction} onKeyDownCapture={noteAction}>
            {view && filter !== 'youtube' && <Results results={view.data} hits={local ? null : hits} hitsError={!local && hitsError} filter={activeFilter} setFilter={setFilter} query={view.query} />}
            {ytAllowed && online && !offlineOnly && (filter === 'youtube' || filter === 'all') && ytQuery.length >= 2 && <YoutubeResults query={ytQuery} limit={filter === 'youtube' ? 25 : 8} />}
          </div>
        </>
      )}
    </Page>
  )
}

/** One "in the lyrics" hit: the matched words are highlighted, always rendered as text. */
export function LyricsHitRow({ hit, query }: { hit: LyricsTextHit; query: string }): ReactNode {
  const tr = useT()
  return (
    <li>
      <button
        type="button"
        data-result
        data-testid="lyrics-hit"
        aria-label={tr('search.lyricsPlay', { title: hit.track.title })}
        onClick={() => playHit(hit, query)}
        className="-mx-2 flex w-[calc(100%+16px)] items-center gap-3 rounded-[14px] p-2 text-left transition hover:bg-white/[0.07] active:scale-[0.99]"
      >
        <Artwork images={hit.track.artwork} size={48} className="h-12 w-12 shrink-0" rounded="rounded-[10px]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold">{hit.track.title}</span>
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
  const ctx = useMemo(() => searchContext(query), [query])
  const albums = results.albums.map((item) => ({ kind: 'album' as const, item }))
  const artists = results.artists.map((item) => ({ kind: 'artist' as const, item }))
  const playlists = results.playlists.map((item) => ({ kind: 'playlist' as const, item }))
  const empty = !results.tracks.length && !albums.length && !artists.length && !playlists.length && !(hits?.length)

  if (empty) return <EmptyState icon={<SearchIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('search.noResults', { query })} hint={tr('search.noResultsHint')} />

  if (filter === 'lyrics') {
    return hitsError ? (
      <ErrorState message={tr('search.lyricsError')} />
    ) : hits?.length ? (
      <ul className="fade-up">{hits.map((h, i) => <LyricsHitRow key={`${h.track.id}:${i}`} hit={h} query={query} />)}</ul>
    ) : (
      <EmptyState icon={<SearchIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('search.noResults', { query })} hint={tr('search.noResultsHint')} />
    )
  }
  if (filter === 'tracks') return <TrackList tracks={results.tracks} context={ctx} />
  if (filter === 'albums') return <CardGrid cards={albums} />
  if (filter === 'artists') return <CardGrid cards={artists} />
  if (filter === 'playlists') return <CardGrid cards={playlists} />

  const best = bestResult(results)
  return (
    <div className="fade-up">
      <div className="mb-8 grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {best && <TopResult best={best} play={() => playBest(results, query)} />}
        {results.tracks.length > 0 && (
          <section className="min-w-0">
            <h2 className="title-section mb-4">{tr('search.songs')}</h2>
            <TrackList tracks={results.tracks.slice(0, 5)} context={ctx} header={false} showAlbum={false} />
          </section>
        )}
      </div>
      {hits && hits.length > 0 && (
        <section className="mb-8" data-testid="lyrics-hits">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="title-section">{tr('search.lyrics')}</h2>
            {hits.length > 4 && (
              <button type="button" onClick={() => setFilter('lyrics')} className="text-action">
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

function TopResult({ best, play }: { best: Best; play: () => void }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const title = best.kind === 'artist' || best.kind === 'playlist' ? best.item.name : best.item.title
  const kind =
    best.kind === 'artist'
      ? tr('search.artistKind')
      : best.kind === 'playlist'
        ? tr('search.playlistKind')
        : tr(best.kind === 'album' ? 'search.albumKind' : 'search.songKind', { artists: artistNames(best.item.artists) })
  const field = useField(best.item.artwork)
  // A song opens its album; without one there is only playing it.
  const open = (): void => {
    if (best.kind !== 'track') go({ name: best.kind, id: best.item.id })
    else if (best.item.album) go({ name: 'album', id: best.item.album.id })
    else play()
  }
  return (
    <section>
      <h2 className="title-section mb-4">{tr('search.topResult')}</h2>
      <div className="field relative rounded-3xl" style={field} data-testid="top-result">
        <button type="button" data-result onClick={open} className="block w-full rounded-3xl p-5 text-left">
          <Artwork images={best.item.artwork} size={120} round={best.kind === 'artist'} className="mb-4 h-28 w-28" rounded="rounded-[18px]" />
          <span className="flex items-center gap-2 pr-14 text-[28px] leading-tight font-bold tracking-tight">
            <span className="truncate">{title}</span>
            {best.kind === 'playlist' && best.item.smart && <SmartMark className="!h-5 !w-5" />}
          </span>
          <span className="mt-1 block truncate pr-14 text-sm text-fg-muted">{kind}</span>
        </button>
        <button
          type="button"
          data-result
          aria-label={tr('card.play', { title })}
          onClick={play}
          className="play-dot absolute right-5 bottom-5 h-13 w-13"
        >
          <Play className="is-play h-6 w-6" fill="currentColor" />
        </button>
      </div>
    </section>
  )
}
