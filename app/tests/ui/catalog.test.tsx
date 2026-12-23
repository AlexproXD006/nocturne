import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Album, AlbumDetail, ArtistDetail, Page, Track } from '@/api/types'
import { Shelf, playCollection } from '@/components/cards'
import { useConnect, useConnectivity, useOffline, usePlayer, useSession } from '@/services'
import { resources } from '@/lib/resource'
import { useNav } from '@/store/nav'
import { setLanguagePref } from '@/i18n'
import { AlbumPage } from '@/pages/Album'
import { ArtistPage } from '@/pages/Artist'
import { LibraryPage } from '@/pages/Library'
import { ArtistSongsPage, GenrePage } from '@/pages/Songs'
import { track, tracks } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: {
    album: vi.fn(),
    artist: vi.fn(),
    artistTracks: vi.fn(),
    libraryAlbums: vi.fn(),
    libraryArtists: vi.fn(),
    libraryPlaylists: vi.fn(),
    libraryGenres: vi.fn(),
    librarySongs: vi.fn(),
    setLiked: vi.fn()
  },
  playTracks: vi.fn(async () => undefined),
  extendContext: vi.fn()
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({
    status: 'signedIn',
    session: { user: { id: 'u1', username: 'demo', displayName: 'Demo' } },
    server: null as unknown,
    logout: async () => undefined
  }))
  const usePlayer = create(() => ({
    queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null },
    status: 'idle',
    toggle: () => undefined,
    playTracks: h.playTracks,
    extendContext: h.extendContext,
    addNext: () => undefined,
    addToQueue: () => undefined
  }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: {}, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})

function setCatalog(on: boolean): void {
  useSession.setState({ server: { name: 'x', version: '1', apiVersion: 1, capabilities: on ? { catalog: true } : {} } } as never)
}

const paged = <T,>(items: T[], offset = 0, limit = 50): Page<T> => ({ items: items.slice(offset, offset + limit), offset, limit, total: items.length })
const record = (id: string, over: Partial<Album> = {}): Album => ({ id, title: `Record ${id}`, artists: [{ id: 'a1', name: 'Nova' }], artwork: [], ...over })
const albumDetail = (list: Track[], over: Partial<AlbumDetail> = {}): AlbumDetail => ({ ...record('al1'), tracks: list, ...over })
const artistDetail = (over: Partial<ArtistDetail> = {}): ArtistDetail => ({ id: 'a1', name: 'Nova', artwork: [], topTracks: tracks(3), albums: [], ...over })

/** Text of the number column of every song row. */
const numbers = (): string[] =>
  screen
    .getAllByRole('row')
    .filter((r) => r.hasAttribute('data-index'))
    .map((r) => r.firstElementChild!.textContent!.trim())

const shelves = (): string[] => screen.getAllByRole('heading', { level: 2 }).map((x) => x.textContent!)

beforeEach(() => {
  Element.prototype.scrollTo = function scrollTo(): void {} as never
  Object.values(h.api).forEach((f) => f.mockReset())
  h.playTracks.mockClear()
  h.extendContext.mockClear()
  resources.clear()
  setCatalog(true)
  useNav.getState().reset()
  useConnectivity.setState({ online: true } as never)
  useOffline.setState({ available: {}, tracks: {}, collections: {} } as never)
  globalThis.IntersectionObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): [] {
      return []
    }
  } as never
})

describe('album page', () => {
  const show = async (detail: AlbumDetail): Promise<void> => {
    h.api.album.mockResolvedValue(detail)
    render(<AlbumPage id="al1" />)
    await screen.findByRole('heading', { name: 'Record al1' })
  }

  it('says how many songs of the record the server has, and links at most two genres', async () => {
    await show(albumDetail(tracks(16), { totalTracks: 22, genres: ['Rap/Hip Hop', 'Pop', 'Rock'] }))
    expect(screen.getByText(/16 of 22 songs/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rock' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pop' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Hip hop' }))
    expect(useNav.getState().route).toEqual({ name: 'genre', id: 'Rap/Hip Hop' })
  })

  it('puts the genres in their own pills, outside the line of details', async () => {
    await show(albumDetail(tracks(2), { genres: ['Pop'] }))
    const pill = screen.getByRole('button', { name: 'Pop' })
    expect(pill).toHaveClass('min-h-11')
    expect(pill.closest('p')).toBeNull()
    expect(screen.getByText(/2 songs/).closest('p')!.textContent).not.toMatch(/Pop|•$/)
  })

  it('shows a dash for a song with no number among numbered ones', async () => {
    await show(albumDetail([track('x', { trackNumber: 2 }), track('y'), track('z', { trackNumber: 3 })]))
    expect(numbers()).toEqual(['2', '–', '3'])
  })

  it('gives each row a single wide template, the one of its header', async () => {
    await show(albumDetail(tracks(2)))
    for (const row of screen.getAllByRole('row')) {
      expect(row.className.split(' ').filter((c) => c.startsWith('md:grid-cols-'))).toEqual(['md:grid-cols-[28px_minmax(0,1fr)_11.5rem]'])
    }
  })

  it('numbers by track, and by disc and track when there are several, also while filtering', async () => {
    await show(
      albumDetail([
        track('x', { trackNumber: 3, discNumber: 1 }),
        track('y', { trackNumber: 1, discNumber: 2 }),
        track('z', { trackNumber: 2, discNumber: 2 })
      ])
    )
    expect(numbers()).toEqual(['1·3', '2·1', '2·2'])
    await userEvent.click(screen.getByRole('button', { name: 'Search in list' }))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search in list' }), 'Title z')
    expect(numbers()).toEqual(['2·2'])
  })

  it('shows the plain track number on a single disc', async () => {
    await show(albumDetail([track('x', { trackNumber: 4, discNumber: 1 }), track('y', { trackNumber: 9 })]))
    expect(numbers()).toEqual(['4', '9'])
  })

  it('looks as before without new data', async () => {
    await show(albumDetail(tracks(3), { totalTracks: 3 }))
    expect(numbers()).toEqual(['1', '2', '3'])
    expect(screen.getByText(/3 songs/)).toBeInTheDocument()
  })

  it('looks as before on a server without the capability', async () => {
    setCatalog(false)
    await show(albumDetail([track('x', { trackNumber: 7 }), track('y', { trackNumber: 8 })], { totalTracks: 9, genres: ['Pop'] }))
    expect(numbers()).toEqual(['1', '2'])
    expect(screen.getByText(/2 songs/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pop' })).not.toBeInTheDocument()
  })
})

describe('artist page', () => {
  const every = tracks(37)
  const show = async (detail: ArtistDetail): Promise<void> => {
    h.api.artist.mockResolvedValue(detail)
    h.api.artistTracks.mockImplementation(async (_id: string, offset: number, limit: number) => paged(every, offset, limit))
    render(<ArtistPage id="a1" />)
    await screen.findByRole('heading', { name: 'Nova' })
  }

  it('splits the records into albums, singles and appearances', async () => {
    await show(
      artistDetail({
        albums: [record('1', { type: 'album', year: 2022 }), record('2', { type: 'single' }), record('3', { type: 'ep' }), record('4', { type: 'compilation' }), record('5')],
        appearsOn: [record('6', { year: 2020, artists: [{ id: 'a2', name: 'Other' }] })]
      })
    )
    expect(shelves()).toEqual(['Popular', 'Albums', 'Singles and EPs', 'Appears on'])
    const shelf = (title: string): HTMLElement => screen.getByRole('heading', { name: title }).closest('section')!
    const titles = (title: string): string[] => within(shelf(title)).getAllByText(/^Record \d$/).map((x) => x.textContent!)
    expect(titles('Albums')).toEqual(['Record 1', 'Record 4', 'Record 5'])
    expect(titles('Singles and EPs')).toEqual(['Record 2', 'Record 3'])
    expect(titles('Appears on')).toEqual(['Record 6'])
    expect(within(shelf('Albums')).getByText('2022 · Nova')).toBeInTheDocument()
    expect(within(shelf('Appears on')).getByText('2020 · Other')).toBeInTheDocument()
  })

  it('leaves out the empty shelves', async () => {
    await show(artistDetail({ albums: [record('2', { type: 'single' })] }))
    expect(shelves()).toEqual(['Popular', 'Singles and EPs'])
  })

  it('plays what is loaded at once and completes the queue with every song', async () => {
    await show(artistDetail({ trackCount: 37 }))
    expect(h.api.artistTracks).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Play' }))
    const context = { type: 'artist', id: 'a1', name: 'Nova' }
    expect(h.playTracks).toHaveBeenCalledWith(artistDetail().topTracks, 0, context, { shuffle: false })
    await waitFor(() => expect(h.extendContext).toHaveBeenCalledWith(every, context))
  })

  it('shuffles every song too', async () => {
    await show(artistDetail({ trackCount: 37 }))
    await userEvent.click(screen.getByRole('button', { name: 'Shuffle play' }))
    expect(h.playTracks).toHaveBeenCalledWith(expect.any(Array), expect.any(Number), expect.anything(), { shuffle: true })
    await waitFor(() => expect(h.extendContext).toHaveBeenCalledWith(every, expect.anything()))
  })

  it('links to every song', async () => {
    await show(artistDetail({ trackCount: 37 }))
    await userEvent.click(screen.getByRole('button', { name: 'See all (37)' }))
    expect(useNav.getState().route).toEqual({ name: 'artistSongs', id: 'a1' })
  })

  it('looks as before on a server without the capability', async () => {
    setCatalog(false)
    await show(artistDetail({ trackCount: 37, albums: [record('1', { type: 'album' }), record('2', { type: 'single' })] }))
    expect(shelves()).toEqual(['Popular', 'Discography'])
    expect(screen.queryByRole('button', { name: /See all/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Play' }))
    expect(h.api.artistTracks).not.toHaveBeenCalled()
    expect(h.extendContext).not.toHaveBeenCalled()
  })

  it('has a page with all the songs, which plays the whole list', async () => {
    const many = tracks(150)
    h.api.artist.mockResolvedValue(artistDetail())
    h.api.artistTracks.mockImplementation(async (_id: string, offset: number, limit: number) => paged(many, offset, limit))
    render(<ArtistSongsPage id="a1" />)
    expect(await screen.findByText('150 songs')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Nova' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(h.playTracks).toHaveBeenCalledWith(many, 0, { type: 'artist', id: 'a1', name: 'Nova' }, { shuffle: false }))
  })
})

describe('artist card', () => {
  const every = tracks(37)
  const context = { type: 'artist', id: 'a1', name: 'Nova' }
  const card = { kind: 'artist' as const, item: { id: 'a1', name: 'Nova', artwork: [] } }
  const serve = (): void => {
    h.api.artist.mockResolvedValue(artistDetail())
    h.api.artistTracks.mockImplementation(async (_id: string, offset: number, limit: number) => paged(every, offset, limit))
  }

  it('starts with the popular songs and completes the queue, as its page does', async () => {
    serve()
    await playCollection(card)
    expect(h.playTracks).toHaveBeenCalledWith(artistDetail().topTracks, 0, context, { shuffle: false })
    await waitFor(() => expect(h.extendContext).toHaveBeenCalledWith(every, context))
  })

  it('sends the whole list at once to another device', async () => {
    serve()
    const remoteCommand = vi.fn(async () => undefined)
    useConnect.setState({ controlling: 'other', remote: {}, remoteCommand } as never)
    try {
      await playCollection(card)
      expect(remoteCommand).toHaveBeenCalledTimes(1)
      expect(remoteCommand.mock.calls[0]).toEqual(['playContext', expect.objectContaining({ trackIds: every.map((t) => t.id) }), expect.anything()])
    } finally {
      useConnect.setState({ controlling: null, remote: null } as never)
    }
  })

  it('plays only the popular ones without the capability', async () => {
    setCatalog(false)
    serve()
    await playCollection(card)
    expect(h.playTracks).toHaveBeenCalledWith(artistDetail().topTracks, 0, context)
    expect(h.api.artistTracks).not.toHaveBeenCalled()
  })
})

describe('shelf arrows', () => {
  const cards = [record('1'), record('2')].map((item) => ({ kind: 'album' as const, item }))
  const sizes = (scrollWidth: number): void => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(scrollWidth)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500)
  }
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('has none when everything fits', () => {
    sizes(500)
    render(<Shelf title="Albums" cards={cards} />)
    expect(screen.queryByRole('button', { name: /Scroll/ })).not.toBeInTheDocument()
  })

  it('disables the one that leads nowhere', () => {
    sizes(900)
    render(<Shelf title="Albums" cards={cards} />)
    const left = screen.getByRole('button', { name: 'Scroll left' })
    const right = screen.getByRole('button', { name: 'Scroll right' })
    expect(left).toBeDisabled()
    expect(right).toBeEnabled()
    const row = screen.getByRole('heading', { name: 'Albums' }).closest('section')!.lastElementChild as HTMLElement
    row.scrollLeft = 400
    fireEvent.scroll(row)
    expect(left).toBeEnabled()
    expect(right).toBeDisabled()
  })
})

describe('library header', () => {
  const show = async (): Promise<HTMLElement> => {
    h.api.libraryPlaylists.mockResolvedValue(paged([]))
    render(<LibraryPage />)
    return screen.findByRole('button', { name: 'Liked Songs' })
  }
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('leaves Downloads to the bottom bar on a phone and keeps the words that fit', async () => {
    const liked = await show()
    expect(screen.getByRole('button', { name: 'Downloads' })).toHaveClass('hidden', 'md:inline-flex')
    expect(within(liked).getByText('Liked Songs')).not.toHaveClass('max-md:sr-only')
  })

  it('leaves only the heart, still named, when the words do not fit', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(358)
    const liked = await show()
    expect(within(liked).getByText('Liked Songs')).toHaveClass('max-md:sr-only')
  })
})

describe('library albums', () => {
  const asked = (): unknown[] => h.api.libraryAlbums.mock.calls.map((c) => c[3])

  it('sends the order and the type, and remembers them', async () => {
    h.api.libraryAlbums.mockResolvedValue(paged([record('1')]))
    const first = render(<LibraryPage tab="albums" />)
    await screen.findByText('Record 1')
    expect(asked()).toEqual([{ sort: 'added', type: undefined }])
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort albums' }), 'year')
    await userEvent.click(screen.getByRole('button', { name: 'Singles and EPs' }))
    await waitFor(() => expect(asked().at(-1)).toEqual({ sort: 'year', type: 'ep,single' }))
    first.unmount()
    resources.clear()
    h.api.libraryAlbums.mockClear()
    render(<LibraryPage tab="albums" />)
    await screen.findByText('Record 1')
    expect(asked()).toEqual([{ sort: 'year', type: 'ep,single' }])
    expect(screen.getByRole('combobox', { name: 'Sort albums' })).toHaveValue('year')
    expect(screen.getByRole('button', { name: 'Singles and EPs' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('has the order and the types in one row, the order first for a phone', async () => {
    h.api.libraryAlbums.mockResolvedValue(paged([record('1')]))
    render(<LibraryPage tab="albums" />)
    await screen.findByText('Record 1')
    const sort = screen.getByRole('combobox', { name: 'Sort albums' }).closest('label')!
    const filters = screen.getByRole('group')
    expect(sort.nextElementSibling).toBe(filters)
    expect(sort).toHaveClass('md:order-last')
    expect(sort.parentElement).toHaveClass('overflow-x-auto')
  })

  it('never mixes the results of two combinations', async () => {
    let late!: (p: Page<Album>) => void
    h.api.libraryAlbums.mockImplementation((_o: number, _l: number, _s: AbortSignal, f: { type?: string }) =>
      f.type === 'album' ? new Promise<Page<Album>>((resolve) => (late = resolve)) : Promise.resolve(paged([record(f.type ?? 'all')]))
    )
    render(<LibraryPage tab="albums" />)
    await screen.findByText('Record all')
    await userEvent.click(screen.getByRole('button', { name: 'Albums' }))
    expect(screen.queryByText('Record all')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Compilations' }))
    await screen.findByText('Record compilation')
    await act(async () => late(paged([record('slow')])))
    expect(screen.queryByText('Record slow')).not.toBeInTheDocument()
    expect(screen.getByText('Record compilation')).toBeInTheDocument()
  })

  it('keeps the controls when a type has no albums', async () => {
    h.api.libraryAlbums.mockImplementation(async (_o: number, _l: number, _s: AbortSignal, f: { type?: string }) => paged(f.type ? [] : [record('1')]))
    render(<LibraryPage tab="albums" />)
    await screen.findByText('Record 1')
    await userEvent.click(screen.getByRole('button', { name: 'Compilations' }))
    expect(await screen.findByText('No albums of this type')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'All' })).toBeInTheDocument()
  })

  it('has nothing new without the capability', async () => {
    setCatalog(false)
    h.api.libraryAlbums.mockResolvedValue(paged([record('1', { year: 2022, type: 'single' })]))
    render(<LibraryPage tab="albums" />)
    await screen.findByText('Record 1')
    expect(screen.queryByRole('tab', { name: 'Genres' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Compilations' })).not.toBeInTheDocument()
    expect(screen.getByText('2022 • SINGLE')).toBeInTheDocument()
    expect(asked()).toEqual([undefined])
  })
})

describe('genres', () => {
  const stored = [track('p', { genres: ['Pop'] }), track('q', { genres: ['Pop', 'Rock'] }), track('r', { genres: ['Jazz'] })]
  const goOffline = (): void => {
    useConnectivity.setState({ online: false } as never)
    useOffline.setState({ tracks: Object.fromEntries(stored.map((t) => [t.id, t])), available: { p: 'pinned', q: 'auto' } } as never)
  }

  it('lists the genres of the server and opens one', async () => {
    h.api.libraryGenres.mockResolvedValue({ items: [{ name: 'Reggaeton', trackCount: 12 }] })
    setLanguagePref('es')
    render(<LibraryPage tab="genres" />)
    await userEvent.click(await screen.findByRole('button', { name: /Reguetón.*12 canciones/ }))
    expect(useNav.getState().route).toEqual({ name: 'genre', id: 'Reggaeton' })
  })

  it('shows the cover of a genre, and nothing when it has none', async () => {
    h.api.libraryGenres.mockResolvedValue({ items: [{ name: 'Pop', trackCount: 3, artwork: [{ url: 'http://x/pop.jpg', width: 300 }] }, { name: 'Rock', trackCount: 1 }] })
    render(<LibraryPage tab="genres" />)
    const pop = await screen.findByRole('button', { name: /Pop/ })
    expect(pop.querySelector('img, [data-art]')).not.toBeNull()
    expect(screen.getByRole('button', { name: /Rock/ }).children).toHaveLength(2)
  })

  it('takes the cover from a downloaded song with no connection', () => {
    goOffline()
    useOffline.setState({ tracks: { p: track('p', { genres: ['Pop'] }), q: track('q', { genres: ['Pop'], artwork: [{ url: 'http://x/q.jpg', width: 300 }] }) } } as never)
    render(<LibraryPage tab="genres" />)
    expect(screen.getByRole('button', { name: /Pop/ }).children).toHaveLength(3)
  })

  it('lists the genres of the downloaded songs with no connection', () => {
    goOffline()
    render(<LibraryPage tab="genres" />)
    expect(screen.getByRole('button', { name: /Pop.*2 songs/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Rock.*1 song/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Jazz/ })).not.toBeInTheDocument()
    expect(h.api.libraryGenres).not.toHaveBeenCalled()
  })

  it('has no genres tab without the capability, even on a remembered route', async () => {
    setCatalog(false)
    h.api.libraryPlaylists.mockResolvedValue(paged([]))
    render(<LibraryPage tab="genres" />)
    expect(screen.getByRole('tab', { name: 'Playlists' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tab', { name: 'Genres' })).not.toBeInTheDocument()
    expect(h.api.libraryGenres).not.toHaveBeenCalled()
  })

  it('plays the whole genre from its page', async () => {
    const many = tracks(130)
    h.api.librarySongs.mockImplementation(async (offset: number, limit: number) => paged(many, offset, limit))
    render(<GenrePage name="Pop" />)
    expect(await screen.findByText('130 songs')).toBeInTheDocument()
    expect(h.api.librarySongs.mock.calls[0]![3]).toBe('Pop')
    expect(screen.getByRole('button', { name: 'Search in list' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(h.playTracks).toHaveBeenCalledWith(many, 0, { type: 'library', id: 'genre:Pop', name: 'Pop' }, { shuffle: false }))
  })

  it('shows only the downloaded songs of the genre with no connection', () => {
    goOffline()
    render(<GenrePage name="Pop" />)
    expect(screen.getByText('2 songs')).toBeInTheDocument()
    expect(screen.queryByText('Title r')).not.toBeInTheDocument()
    expect(h.api.librarySongs).not.toHaveBeenCalled()
  })
})
