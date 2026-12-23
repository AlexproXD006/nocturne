import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowDownToLine, AudioLines, Disc3, Heart, Library as LibraryIcon, ListMusic, Plus, Sparkles } from 'lucide-react'
import { api } from '../services'
import { usePaged } from '../hooks/usePaged'
import { useSelectedTabInView } from '../hooks/useSelectedTabInView'
import { useNav, type LibraryTab } from '../store/nav'
import { CardGrid, CardSkeletonGrid, type CardItem } from '../components/cards'
import { Artwork, EmptyState, ErrorState, Spinner, cx } from '../components/common'
import { TrackList } from '../components/TrackList'
import { formatTotal, plural } from '../lib/format'
import { prefersReducedMotion, useSettings } from '../store/settings'
import { HeroHeader, Page, PlayButtons } from './Page'
import { CreatePlaylistDialog, NewPlaylistTile, usePlaylistsEnabled } from '../components/Playlists'
import { CreateSmartPlaylistDialog, SmartPlaylistTile } from '../components/SmartPlaylistEditor'
import { useSmartPlaylistsEnabled } from '../hooks/useSmartPlaylistsEnabled'
import { ImportSpotifyTile, SpotifyImportDialog, SpotifyImports, useSpotifyImportEnabled } from '../components/Spotify'
import { useT, type MessageKey } from '../i18n'
import { DownloadButton } from '../components/DownloadButton'
import { useConnectivity, useOffline } from '../services'
import type { AlbumSort, LibraryGenre, Track } from '../api/types'
import { useResource } from '../hooks/useResource'
import { useCatalogEnabled } from '../hooks/useCatalogEnabled'
import { useOfflineSongs } from '../hooks/useOfflineSongs'
import { SortSelect } from '../components/SortSelect'
import { ALBUM_FILTERS, ALBUM_SORTS, FILTER_TYPES, saveAlbumView, savedAlbumView, type AlbumFilter, type AlbumView } from '../lib/albumView'
import { genreBackground, genreLabel } from '../lib/genres'
import { scrollParent } from '../lib/scrollParent'

/** Loading placeholder for a list of songs (matches the TrackList row height). */
function SongsSkeleton(): ReactNode {
  const tr = useT()
  return (
    <div aria-busy="true" aria-label={tr('ui.loading')}>
      <div className="skeleton mb-4 h-7 w-32 rounded" />
      <div className="skeleton my-6 h-14 w-14 rounded-full" />
      <div className="-mx-3 space-y-1">
        {Array.from({ length: 10 }, (_, i) => (
          <div key={i} className="skeleton mx-3 h-14 rounded-lg" />
        ))}
      </div>
    </div>
  )
}

const TABS: { id: LibraryTab; label: MessageKey }[] = [
  { id: 'playlists', label: 'lib.playlists' },
  { id: 'albums', label: 'lib.albums' },
  { id: 'artists', label: 'lib.artists' },
  { id: 'songs', label: 'lib.songs' },
  { id: 'genres', label: 'lib.genres' }
]

const SORT_LABEL: Record<AlbumSort, MessageKey> = {
  added: 'albumSort.added',
  title: 'albumSort.title',
  artist: 'albumSort.artist',
  year: 'albumSort.year'
}

const FILTER_LABEL: Record<AlbumFilter, MessageKey> = {
  all: 'lib.typeAll',
  album: 'lib.albums',
  single: 'artist.singles',
  compilation: 'lib.compilations'
}

/** `view`: how the albums are sorted and filtered (capabilities.catalog). */
function LibraryGrid({ tab, view }: { tab: LibraryTab; view?: AlbumView }): ReactNode {
  const tr = useT()
  // Each combination is its own list, so one never shows the albums of another while loading.
  const key = view ? `library:${tab}:${view.sort}:${view.filter}` : `library:${tab}`
  const paged = usePaged<CardItem>(key, async (offset, limit, signal) => {
    if (tab === 'albums') {
      const p = await api.libraryAlbums(offset, limit, signal, view && { sort: view.sort, type: FILTER_TYPES[view.filter] })
      return { ...p, items: p.items.map((item) => ({ kind: 'album' as const, item })) }
    }
    if (tab === 'artists') {
      const p = await api.libraryArtists(offset, limit, signal)
      return { ...p, items: p.items.map((item) => ({ kind: 'artist' as const, item })) }
    }
    const p = await api.libraryPlaylists(offset, limit, signal)
    return { ...p, items: p.items.map((item) => ({ kind: 'playlist' as const, item })) }
  })

  const canCreate = usePlaylistsEnabled() && tab === 'playlists'
  const canImport = useSpotifyImportEnabled() && tab === 'playlists'
  const canSmart = useSmartPlaylistsEnabled() && tab === 'playlists'
  const [creating, setCreating] = useState(false)
  const [creatingSmart, setCreatingSmart] = useState(false)
  const [importing, setImporting] = useState(false)
  const dialog = (
    <>
      {creating && <CreatePlaylistDialog onClose={() => setCreating(false)} />}
      {creatingSmart && <CreateSmartPlaylistDialog onClose={() => setCreatingSmart(false)} />}
      {importing && <SpotifyImportDialog onClose={() => setImporting(false)} />}
    </>
  )

  if (paged.error && paged.items.length === 0) return <ErrorState message={paged.error} onRetry={paged.reload} />
  if (paged.loading && paged.items.length === 0) return <CardSkeletonGrid />
  if (paged.done && paged.items.length === 0) {
    if (view && view.filter !== 'all') {
      return <EmptyState icon={<LibraryIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('lib.noAlbumsFilter')} />
    }
    return (
      <>
        <EmptyState
          icon={<LibraryIcon className="h-9 w-9" strokeWidth={1.4} />}
          title={tr(`lib.no${tab[0]!.toUpperCase()}${tab.slice(1)}` as MessageKey)}
          hint={
            canCreate
              ? tr('lib.emptyCreate')
              : canImport
                ? tr('lib.emptyImport')
                : tr('lib.emptyServer')
          }
          action={
            (canCreate || canSmart || canImport) && (
              <div className="flex flex-wrap justify-center gap-2">
                {canCreate && (
                  <button
                    type="button"
                    onClick={() => setCreating(true)}
                    className="inline-flex h-11 items-center gap-2 rounded-full bg-accent px-5 text-sm font-bold text-ink-950 transition hover:brightness-110 active:scale-[0.98]"
                  >
                    <Plus className="h-4 w-4" aria-hidden /> {tr('lib.newPlaylist')}
                  </button>
                )}
                {canSmart && (
                  <button
                    type="button"
                    onClick={() => setCreatingSmart(true)}
                    className="inline-flex h-11 items-center gap-2 rounded-full bg-white/[0.08] px-5 text-sm font-bold transition hover:bg-white/[0.14] active:scale-[0.98]"
                  >
                    <Sparkles className="h-4 w-4 text-accent" aria-hidden /> {tr('smart.kind')}
                  </button>
                )}
                {canImport && (
                  <button
                    type="button"
                    onClick={() => setImporting(true)}
                    className="inline-flex h-11 items-center gap-2 rounded-full bg-white/[0.08] px-5 text-sm font-bold transition hover:bg-white/[0.14] active:scale-[0.98]"
                  >
                    <AudioLines className="h-4 w-4 text-[#1ed760]" aria-hidden /> {tr('sp.import')}
                  </button>
                )}
              </div>
            )
          }
        />
        {dialog}
      </>
    )
  }
  return (
    <>
      <CardGrid
        total={paged.total}
        cards={paged.items}
        leading={
          canCreate || canSmart || canImport ? (
            <>
              {canCreate && <NewPlaylistTile onClick={() => setCreating(true)} />}
              {canSmart && <SmartPlaylistTile onClick={() => setCreatingSmart(true)} />}
              {canImport && <ImportSpotifyTile onClick={() => setImporting(true)} />}
            </>
          ) : undefined
        }
      />
      {dialog}
      {!paged.done && (
        <div ref={paged.sentinel} className="flex justify-center py-8">
          {paged.loading && <Spinner />}
        </div>
      )}
    </>
  )
}

/** The albums with their sort menu and type filters. */
function LibraryAlbums(): ReactNode {
  const tr = useT()
  const ref = useRef<HTMLDivElement>(null)
  const [view, setView] = useState(savedAlbumView)
  const change = (next: AlbumView): void => {
    setView(next)
    saveAlbumView(next)
    const scroller = scrollParent(ref.current)
    if (scroller) scroller.scrollTop = 0
  }
  return (
    <div ref={ref}>
      {/* One row. A phone scrolls it sideways with the order first; on wider screens the order goes to the right.
          The vertical padding keeps focus rings from being clipped. */}
      <div className="hide-scrollbar -mx-4 -mt-1 mb-3 flex items-center gap-2 overflow-x-auto px-4 py-1 md:-mx-1 md:px-1">
        <SortSelect
          value={view.sort}
          usual="added"
          label={tr('albumSort.label')}
          options={ALBUM_SORTS.map((s) => ({ value: s, label: tr(SORT_LABEL[s]) }))}
          onChange={(sort) => change({ ...view, sort })}
          className="h-11 shrink-0 md:order-last md:ml-auto"
        />
        <div className="flex shrink-0 gap-2" role="group" aria-label={tr('lib.albumFilter')}>
          {ALBUM_FILTERS.map((filter) => (
            <button
              key={filter}
              type="button"
              aria-pressed={view.filter === filter}
              onClick={() => change({ ...view, filter })}
              className={cx('min-h-11 min-w-11 rounded-full px-4 text-sm font-medium whitespace-nowrap transition', view.filter === filter ? 'bg-fg text-ink-950' : 'bg-white/[0.07] hover:bg-white/[0.12]')}
            >
              {tr(FILTER_LABEL[filter])}
            </button>
          ))}
        </div>
      </div>
      <LibraryGrid tab="albums" view={view} />
    </div>
  )
}

function GenreGrid({ genres }: { genres: LibraryGenre[] }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  return (
    <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
      {genres.map((g) => (
        <li key={g.name}>
          {/* Dark in every theme, so the text stays white. Tall enough for two lines of name above the cover. */}
          <button
            type="button"
            onClick={() => go({ name: 'genre', id: g.name })}
            style={{ backgroundColor: genreBackground(g.name) }}
            className="group relative flex h-32 w-full flex-col items-start justify-start overflow-hidden rounded-[var(--radius-card)] p-3 text-left text-white transition active:scale-[0.98]"
          >
            <span className="line-clamp-2 text-lg leading-tight font-extrabold break-words">{genreLabel(g.name, tr)}</span>
            {/* 75 % would fall under 4.5:1 on the yellow and cyan hues. */}
            <span className="text-xs font-semibold opacity-85">{plural(g.trackCount)}</span>
            {g.artwork?.length ? (
              <span
                aria-hidden
                className="absolute -right-2.5 -bottom-2.5 h-[72px] w-[72px] [transform:rotate(16deg)] shadow-lg shadow-black/40 transition-transform duration-200 group-hover:[transform:rotate(8deg)_scale(1.04)] motion-reduce:transition-none"
              >
                <Artwork images={g.artwork} size={72} rounded="rounded-[6px]" className="h-full w-full" />
              </span>
            ) : null}
          </button>
        </li>
      ))}
    </ul>
  )
}

function LibraryGenres(): ReactNode {
  const tr = useT()
  const res = useResource('library:genres', (signal) => api.libraryGenres(signal))
  if (!res.data) return res.error ? <ErrorState message={res.error} onRetry={res.reload} /> : <CardSkeletonGrid />
  if (res.data.items.length === 0) {
    return <EmptyState icon={<LibraryIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('lib.noGenres')} hint={tr('lib.emptyServer')} />
  }
  return <GenreGrid genres={res.data.items} />
}

function LibrarySongs(): ReactNode {
  const tr = useT()
  const paged = usePaged('library:songs', (offset, limit, signal) => api.librarySongs(offset, limit, signal), 100)
  const ctx = { type: 'library' as const, id: 'all', name: tr('lib.allSongs') }

  if (paged.error && paged.items.length === 0) return <ErrorState message={paged.error} onRetry={paged.reload} />
  if (paged.loading && paged.items.length === 0) return <SongsSkeleton />
  if (paged.done && paged.items.length === 0) {
    return <EmptyState icon={<LibraryIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('lib.noSongs')} hint={tr('lib.emptyServer')} />
  }
  return (
    <>
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-xl font-bold tracking-tight">{tr('lib.songs')}</h2>
        {paged.total > 0 && <span className="text-sm text-fg-muted">{plural(paged.total)}</span>}
      </div>
      <PlayButtons tracks={paged.items} context={ctx} loadTracks={paged.loadAll} />
      <TrackList tracks={paged.items} context={ctx} total={paged.total} searchable loadAll={paged.loadAll} />
      {!paged.done && (
        <div ref={paged.sentinel} className="flex justify-center py-8">
          {paged.loading && <Spinner />}
        </div>
      )}
    </>
  )
}

/** The genres of a set of songs, the biggest first. */
function genresOf(songs: Track[]): LibraryGenre[] {
  const found = new Map<string, LibraryGenre>()
  for (const t of songs) {
    for (const name of t.genres ?? []) {
      const g = found.get(name) ?? { name, trackCount: 0 }
      g.trackCount++
      // The cover stored with a downloaded song is the one that loads with no connection.
      if (!g.artwork && t.artwork.length > 0) g.artwork = t.artwork
      found.set(name, g)
    }
  }
  return [...found.values()].sort((a, b) => b.trackCount - a.trackCount || a.name.localeCompare(b.name))
}

/** What can be browsed with no connection: downloaded playlists / albums / mixes and the stored songs. */
function OfflineLibrary({ tab }: { tab: LibraryTab }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const collections = useOffline((s) => s.collections)
  const songs = useOfflineSongs()
  const ctx = { type: 'library' as const, id: 'offline', name: tr('lib.allSongs') }
  if (tab === 'songs') {
    if (songs.length === 0) return <EmptyState icon={<ArrowDownToLine className="h-9 w-9" strokeWidth={1.4} />} title={tr('offline.emptyTitle')} hint={tr('offline.emptyHint')} />
    return (
      <>
        <PlayButtons tracks={songs} context={ctx} />
        <TrackList tracks={songs} context={ctx} searchable />
      </>
    )
  }
  if (tab === 'genres') {
    const genres = genresOf(songs)
    if (genres.length === 0) return <EmptyState icon={<ArrowDownToLine className="h-9 w-9" strokeWidth={1.4} />} title={tr('offline.emptyTitle')} hint={tr('offline.emptyHint')} />
    return <GenreGrid genres={genres} />
  }
  const kinds = tab === 'albums' ? ['album'] : tab === 'playlists' ? ['playlist', 'mix'] : []
  const list = Object.values(collections).filter((c) => kinds.includes(c.kind))
  if (list.length === 0) return <EmptyState icon={<ArrowDownToLine className="h-9 w-9" strokeWidth={1.4} />} title={tr('offline.emptyTitle')} hint={tr('offline.emptyHint')} />
  return (
    <ul className="space-y-1">
      {list.map((c) => (
        <li key={c.key}>
          <button type="button" onClick={() => go({ name: c.kind, id: c.id })} className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-white/[0.06]">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-md bg-white/[0.08]">
              {c.kind === 'album' ? <Disc3 className="h-5 w-5 text-fg-muted" /> : <ListMusic className="h-5 w-5 text-fg-muted" />}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold">{c.name}</span>
              <span className="block truncate text-xs text-fg-muted">{tr(`dl.kind.${c.kind}` as 'dl.kind.mix')}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}

/** Title and shortcuts. On a phone they share one line and Downloads stays in the bottom bar. */
function LibraryHeader(): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const title = tr('lib.title')
  const liked = tr('nav.likedSongs')
  const row = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const label = useRef<HTMLSpanElement>(null)
  // Only the heart is left when the words do not fit; they depend on the language, so it is measured.
  useLayoutEffect(() => {
    const el = row.current!
    const fit = (): void => {
      label.current!.classList.remove('max-md:sr-only')
      if (el.scrollWidth > el.clientWidth) label.current!.classList.add('max-md:sr-only')
    }
    fit()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    observer.observe(heading.current!) // a late web font widens it
    return () => observer.disconnect()
  }, [title, liked])
  return (
    <div ref={row} className="mb-6 flex items-center justify-between gap-3 md:flex-wrap md:gap-4">
      <h1 ref={heading} className="shrink-0 text-2xl font-extrabold tracking-tight whitespace-nowrap sm:text-3xl">{title}</h1>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <button onClick={() => go({ name: 'downloads' })} className="hidden items-center gap-2 rounded-full bg-white/[0.07] px-4 py-2 text-sm font-medium hover:bg-white/[0.12] md:inline-flex">
          <ArrowDownToLine className="h-4 w-4 text-accent" /> {tr('dl.nav')}
        </button>
        <button onClick={() => go({ name: 'liked' })} className="relative inline-flex items-center justify-center gap-2 rounded-full bg-white/[0.07] px-4 py-2 text-sm font-medium whitespace-nowrap hover:bg-white/[0.12] max-md:min-h-11 max-md:min-w-11">
          <Heart className="h-4 w-4 text-accent" fill="currentColor" /> <span ref={label}>{liked}</span>
        </button>
      </div>
    </div>
  )
}

export function LibraryPage({ tab: asked = 'playlists' }: { tab?: LibraryTab }): ReactNode {
  const catalog = useCatalogEnabled()
  // A remembered route may ask for genres from a server that has none.
  const tab = asked === 'genres' && !catalog ? 'playlists' : asked
  const tr = useT()
  const replace = useNav((s) => s.replace)
  const reduced = prefersReducedMotion(useSettings((s) => s.motion))
  const online = useConnectivity((s) => s.online)
  const tabs = useSelectedTabInView(tab)
  return (
    <Page>
      <LibraryHeader />
      <div ref={tabs} className="hide-scrollbar -mx-4 mb-6 flex gap-2 overflow-x-auto px-4 md:mx-0 md:px-0" role="tablist">
        {TABS.filter((t) => catalog || t.id !== 'genres').map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => replace({ name: 'library', tab: t.id })}
            className={cx('shrink-0 rounded-full px-4 py-1.5 text-sm font-medium transition', tab === t.id ? 'bg-fg text-ink-950' : 'bg-white/[0.07] hover:bg-white/[0.12]')}
          >
            {tr(t.label)}
          </button>
        ))}
      </div>
      <div key={tab} className={cx(!reduced && 'fade-up')}>
        {!online ? (
          <OfflineLibrary tab={tab} />
        ) : (
          <>
            {tab === 'playlists' && <SpotifyImports />}
            {tab === 'songs' ? (
              <LibrarySongs />
            ) : tab === 'genres' ? (
              <LibraryGenres />
            ) : tab === 'albums' && catalog ? (
              <LibraryAlbums />
            ) : (
              <LibraryGrid tab={tab} />
            )}
          </>
        )}
      </div>
    </Page>
  )
}

export function LikedPage(): ReactNode {
  const tr = useT()
  const paged = usePaged('library:tracks', (offset, limit, signal) => api.libraryTracks(offset, limit, signal), 100)
  const ctx = { type: 'library' as const, id: 'liked', name: tr('nav.likedSongs') }
  const total = paged.items.reduce((s, t) => s + t.duration, 0)
  return (
    <Page tint="rgb(123 92 255 / 0.35)">
      <HeroHeader
        images={undefined}
        kind={tr('nav.playlist')}
        title={tr('nav.likedSongs')}
        fallback={
          <div className="flex h-48 w-48 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-[#7b5cff] shadow-2xl shadow-black/60 md:h-56 md:w-56">
            <Heart className="h-20 w-20 text-white" fill="currentColor" />
          </div>
        }
        meta={paged.total ? `${plural(paged.total)}${paged.done ? ` • ${formatTotal(total)}` : ''}` : null}
      />
      <PlayButtons tracks={paged.items} context={ctx} loadTracks={paged.loadAll}>
        <DownloadButton tracks={paged.items} loadTracks={paged.loadAll} />
      </PlayButtons>
      {paged.error && paged.items.length === 0 && <ErrorState message={paged.error} onRetry={paged.reload} />}
      {paged.done && paged.items.length === 0 && (
        <EmptyState icon={<Heart className="h-9 w-9" strokeWidth={1.4} />} title={tr('lib.likedEmpty')} hint={tr('lib.likedEmptyHint')} />
      )}
      {paged.items.length > 0 && <TrackList tracks={paged.items} context={ctx} total={paged.total} searchable loadAll={paged.loadAll} />}
      {!paged.done && (
        <div ref={paged.sentinel} className="flex justify-center py-8">
          {paged.loading && <Spinner />}
        </div>
      )}
    </Page>
  )
}
