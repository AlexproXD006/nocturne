import { useRef, useState, type ReactNode } from 'react'
import { ArrowDownToLine, AudioLines, CirclePlus, Disc3, FileUp, Heart, Library as LibraryIcon, ListMusic, Plus, Search, Sparkles } from 'lucide-react'
import { api } from '../services'
import { usePaged } from '../hooks/usePaged'
import { useSelectedTabInView } from '../hooks/useSelectedTabInView'
import { useUploadsEnabled } from '../hooks/useUploads'
import { useNav, type LibraryTab } from '../store/nav'
import { CardGrid, CardSkeletonGrid, type CardItem } from '../components/cards'
import { Artwork, EmptyState, ErrorState, IconButton, Spinner, cx } from '../components/common'
import { TrackList } from '../components/TrackList'
import { formatTotal, plural } from '../lib/format'
import { prefersReducedMotion, useSettings } from '../store/settings'
import { HeroHeader, Page, PageTitle, PlayButtons } from './Page'
import { OpenPlaylistsLink } from './OpenPlaylists'
import { readJson, writeJson } from '../lib/storage'
import { CreatePlaylistDialog, NewPlaylistTile, usePlaylistsEnabled } from '../components/Playlists'
import { CreateSmartPlaylistDialog, SmartPlaylistTile } from '../components/SmartPlaylistEditor'
import { useSmartPlaylistsEnabled } from '../hooks/useSmartPlaylistsEnabled'
import { ImportSpotifyTile, SpotifyImportDialog, SpotifyImports, useSpotifyImportEnabled } from '../components/Spotify'
import { useT, type MessageKey } from '../i18n'
import { DownloadButton } from '../components/DownloadButton'
import { useConnectivity, useOffline, useSession } from '../services'
import type { AlbumSort, LibraryGenre, SongSort, Track } from '../api/types'
import { useResource } from '../hooks/useResource'
import { useCatalogEnabled } from '../hooks/useCatalogEnabled'
import { useSongScopeEnabled } from '../hooks/useSongScopeEnabled'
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
      <div className="skeleton mb-12 h-11 w-60 rounded-full" />
      {Array.from({ length: 10 }, (_, i) => (
        <div key={i} className="mb-4 flex items-center gap-4">
          <div className="skeleton h-11 w-11 rounded-[10px]" />
          <div className="skeleton h-4 w-48 rounded" />
        </div>
      ))}
    </div>
  )
}

const TABS: { id: LibraryTab; label: MessageKey }[] = [
  { id: 'songs', label: 'lib.songs' },
  { id: 'playlists', label: 'lib.playlists' },
  { id: 'albums', label: 'lib.albums' },
  { id: 'artists', label: 'lib.artists' },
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
                    className="btn btn-main"
                  >
                    <Plus aria-hidden /> {tr('lib.newPlaylist')}
                  </button>
                )}
                {canSmart && (
                  <button
                    type="button"
                    onClick={() => setCreatingSmart(true)}
                    className="btn btn-quiet"
                  >
                    <Sparkles className="text-accent" aria-hidden /> {tr('smart.kind')}
                  </button>
                )}
                {canImport && (
                  <button
                    type="button"
                    onClick={() => setImporting(true)}
                    className="btn btn-quiet"
                  >
                    <AudioLines className="text-[#1ed760]" aria-hidden /> {tr('sp.import')}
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
      <div className="chips mb-3">
        <SortSelect
          value={view.sort}
          usual="added"
          label={tr('albumSort.label')}
          options={ALBUM_SORTS.map((s) => ({ value: s, label: tr(SORT_LABEL[s]) }))}
          onChange={(sort) => change({ ...view, sort })}
          className="h-11 shrink-0 md:order-last md:ml-auto md:h-10"
        />
        <div className="flex shrink-0 gap-2" role="group" aria-label={tr('lib.albumFilter')}>
          {ALBUM_FILTERS.map((filter) => (
            <button
              key={filter}
              type="button"
              aria-pressed={view.filter === filter}
              onClick={() => change({ ...view, filter })}
              className="chip"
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

export function GenreGrid({ genres }: { genres: LibraryGenre[] }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  return (
    <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:gap-4 lg:grid-cols-4 xl:grid-cols-5">
      {genres.map((g) => (
        <li key={g.name}>
          {/* Dark in every theme, so the text stays white. The name keeps clear of the cover. */}
          <button
            type="button"
            onClick={() => go({ name: 'genre', id: g.name })}
            style={{ backgroundColor: genreBackground(g.name) }}
            className="group relative flex h-28 w-full flex-col items-start justify-end overflow-hidden rounded-[18px] p-4 text-left text-white transition active:scale-[0.98]"
          >
            <span className="line-clamp-2 max-w-[calc(100%-72px)] text-[17px] leading-tight font-bold tracking-tight break-words">{genreLabel(g.name, tr)}</span>
            {/* 75 % would fall under 4.5:1 on the yellow and cyan hues. */}
            <span className="mt-0.5 text-[13px] opacity-85">{plural(g.trackCount)}</span>
            {g.artwork?.length ? (
              <span
                aria-hidden
                className="absolute top-0 right-0 h-[84px] w-[84px] overflow-hidden rounded-bl-[16px]"
              >
                <Artwork images={g.artwork} size={84} rounded="" className="h-full w-full" />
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

const SONG_SORTS: { value: SongSort; label: MessageKey }[] = [
  { value: 'title', label: 'songSort.title' },
  { value: 'added', label: 'songSort.added' },
  { value: 'plays', label: 'songSort.plays' },
  { value: 'energy', label: 'songSort.energy' }
]
const SONG_SORT_KEY = 'nocturne.library-songs.v1'

function savedSongSort(): SongSort {
  const saved = readJson<unknown>(SONG_SORT_KEY, null)
  return SONG_SORTS.find((s) => s.value === saved)?.value ?? 'title'
}

function LibrarySongs(): ReactNode {
  const tr = useT()
  const canSort = useSession((s) => s.server?.capabilities?.songSort === true)
  const measured = useSession((s) => s.server?.capabilities?.sound === true)
  const [chosen, setChosen] = useState(savedSongSort)
  const sort = canSort && (measured || chosen !== 'energy') ? chosen : 'title'
  const paged = usePaged(sort === 'title' ? 'library:songs' : `library:songs:${sort}`, (offset, limit, signal) => api.librarySongs(offset, limit, signal, undefined, sort === 'title' ? undefined : sort), 100)
  const ctx = { type: 'library' as const, id: 'all', name: tr('lib.allSongs') }

  if (paged.error && paged.items.length === 0) return <ErrorState message={paged.error} onRetry={paged.reload} />
  if (paged.loading && paged.items.length === 0) return <SongsSkeleton />
  if (paged.done && paged.items.length === 0) {
    return <EmptyState icon={<LibraryIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('lib.noSongs')} hint={tr('lib.emptyServer')} />
  }
  return (
    <>
      <TrackList
        tracks={paged.items}
        context={ctx}
        total={paged.total}
        searchable
        playable
        loadAll={paged.loadAll}
        sortedBy={sort === 'title' ? 'title' : undefined}
        tools={
          canSort && (
            <SortSelect
              compact
              value={sort}
              usual="title"
              label={tr('ps.label')}
              options={SONG_SORTS.filter((o) => measured || o.value !== 'energy').map((o) => ({ value: o.value, label: tr(o.label) }))}
              onChange={(next) => {
                setChosen(next)
                writeJson(SONG_SORT_KEY, next)
              }}
            />
          )
        }
      />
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
    return <TrackList tracks={songs} context={ctx} searchable playable />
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
          <button type="button" onClick={() => go({ name: c.kind, id: c.id })} className="flex w-full items-center gap-3 rounded-[14px] px-2 py-2 text-left hover:bg-white/[0.06]">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[10px] bg-white/[0.08]">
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

export function LibraryPage({ tab: asked = 'songs' }: { tab?: LibraryTab }): ReactNode {
  const catalog = useCatalogEnabled()
  // A remembered route may ask for genres from a server that has none.
  const tab = asked === 'genres' && !catalog ? 'songs' : asked
  const tr = useT()
  const replace = useNav((s) => s.replace)
  const go = useNav((s) => s.go)
  const reduced = prefersReducedMotion(useSettings((s) => s.motion))
  const online = useConnectivity((s) => s.online)
  const tabs = useSelectedTabInView(tab)
  const own = useSongScopeEnabled() && online
  const uploads = useUploadsEnabled() && online
  return (
    <Page>
      <PageTitle
        actions={
          <IconButton label={tr('nav.search')} size="lg" onClick={() => go({ name: 'search' })} className="text-fg md:hidden">
            <Search className="h-6 w-6" />
          </IconButton>
        }
      >
        {tr('nav.libraryShort')}
      </PageTitle>
      <div ref={tabs} className="chips mt-3 mb-4 md:mt-4">
        <div className="contents" role="tablist">
          {TABS.filter((t) => catalog || t.id !== 'genres').map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => replace({ name: 'library', tab: t.id })} className="chip">
              {tr(t.label)}
            </button>
          ))}
        </div>
        <button type="button" onClick={() => go({ name: 'liked' })} className="chip">
          <Heart fill="currentColor" /> {tr('nav.likedShort')}
        </button>
        {own && (
          <button type="button" onClick={() => go({ name: 'added' })} className="chip">
            <CirclePlus /> {tr('added.title')}
          </button>
        )}
        {uploads && (
          <button type="button" onClick={() => go({ name: 'uploads' })} className="chip">
            <FileUp /> {tr('upl.title')}
          </button>
        )}
        <button type="button" onClick={() => go({ name: 'downloads' })} className="chip">
          <ArrowDownToLine /> {tr('lib.downloaded')}
        </button>
      </div>
      <div key={tab} className={cx(!reduced && 'fade-up')}>
        {!online ? (
          <OfflineLibrary tab={tab} />
        ) : (
          <>
            {tab === 'playlists' && <OpenPlaylistsLink className="mb-4" />}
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
    <Page>
      <HeroHeader
        images={undefined}
        kind={tr('nav.playlist')}
        title={tr('nav.likedSongs')}
        fallback={
          <div className="head-cover flex items-center justify-center rounded-[18px] bg-accent text-ink-950">
            <Heart className="h-1/3 w-1/3" fill="currentColor" />
          </div>
        }
        meta={paged.total ? `${plural(paged.total)}${paged.done ? `, ${formatTotal(total)}` : ''}` : null}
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
