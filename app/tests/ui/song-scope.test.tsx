import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AddedSong, SongScope, Track } from '@/api/types'
import { ApiError } from '@/api/errors'
import { useConnectivity, useSession } from '@/services'
import { resources } from '@/lib/resource'
import { useLikes } from '@/store/likes'
import { useNav } from '@/store/nav'
import { useSharedSongs, useSongLibrary } from '@/store/songLibrary'
import { useUi } from '@/store/ui'
import { SongLibraryHost } from '@/components/SongLibrary'
import { TrackMenu } from '@/components/trackMenu'
import { AddedPage } from '@/pages/Added'
import { LibraryPage } from '@/pages/Library'
import { LibrarySettingsRows } from '@/pages/LibrarySettings'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: {
    songScope: vi.fn(),
    setSongShared: vi.fn(),
    addSongToLibrary: vi.fn(),
    removeSongFromLibrary: vi.fn(),
    addedSongs: vi.fn(),
    libraryPrefs: vi.fn(),
    saveLibraryPrefs: vi.fn(),
    librarySongs: vi.fn()
  },
  playTracks: vi.fn(async () => undefined)
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'me', username: 'demo' } }, server: null as unknown }))
  const usePlayer = create(() => ({
    queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null },
    status: 'idle',
    toggle: () => undefined,
    playTracks: h.playTracks,
    addNext: () => undefined,
    addToQueue: () => undefined
  }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: { kind: 'web' }, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})

const marta = { id: 'u2', name: 'Marta', avatar: [] }
const me = { id: 'me', name: 'Demo', avatar: [] }
const scope = (over: Partial<SongScope> = {}): SongScope => ({
  inLibrary: true, scope: 'private', mine: true, addedBy: me, addedAt: '2026-12-03T10:00:00Z', canShare: true, canRemove: true, ...over
})
const everyone = (over: Partial<SongScope> = {}): SongScope => scope({ scope: 'everyone', canRemove: false, ...over })
const song = (id: string, over: Partial<AddedSong> = {}): AddedSong => ({ track: track(id), at: '2026-12-03T10:00:00Z', shared: false, source: 'youtube', ...over })
const page = <T,>(items: T[], total = items.length) => ({ items, offset: 0, limit: 50, total })
const refused = (code: string, status = 409): ApiError => {
  const err = ApiError.fromStatus(status, 'raw server text')
  err.serverCode = code
  return err
}
const toasts = (): string[] => useUi.getState().toasts.map((t) => t.message)
const server = (capabilities: object): void => useSession.setState({ server: { name: 'x', version: '2', apiVersion: 1, capabilities } } as never)

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  h.playTracks.mockClear()
  resources.clear()
  useNav.getState().reset()
  useLikes.getState().reset()
  useSongLibrary.getState().close()
  useUi.setState({ toasts: [] })
  useConnectivity.setState({ online: true } as never)
  server({ songScope: true })
  vi.stubGlobal('IntersectionObserver', class {
    observe(): void {}
    disconnect(): void {}
  })
})

function open(t: Track = track('s1')): HTMLElement {
  render(<SongLibraryHost />)
  act(() => useSongLibrary.getState().open(t))
  return screen.getByRole('dialog', { name: 'Library' })
}
const shareSwitch = (): Promise<HTMLElement> => screen.findByRole('switch', { name: 'Share with everybody' })

describe('song menu', () => {
  const menu = (t: Track): void => void render(<TrackMenu track={t} x={0} y={0} onClose={() => undefined} />)

  it('opens the dialog of the song without asking the server first', async () => {
    menu(track('s1'))
    const entry = screen.getByRole('menuitem', { name: 'Library…' })
    expect(h.api.songScope).not.toHaveBeenCalled()
    await userEvent.click(entry)
    expect(useSongLibrary.getState().track?.id).toBe('s1')
  })

  it('is not there with an older server, offline or for a streamed song', () => {
    server({})
    const { unmount } = render(<TrackMenu track={track('s1')} x={0} y={0} onClose={() => undefined} />)
    expect(screen.queryByRole('menuitem', { name: 'Library…' })).toBeNull()
    unmount()
    server({ songScope: true })
    act(() => useConnectivity.setState({ online: false } as never))
    const offline = render(<TrackMenu track={track('s1')} x={0} y={0} onClose={() => undefined} />)
    expect(screen.queryByRole('menuitem', { name: 'Library…' })).toBeNull()
    offline.unmount()
    act(() => useConnectivity.setState({ online: true } as never))
    menu(track('yt:abc', { source: 'youtube' }))
    expect(screen.queryByRole('menuitem', { name: 'Library…' })).toBeNull()
  })
})

describe('whose library a song is in', () => {
  it('waits for the answer inside the dialog', async () => {
    let answer!: (s: SongScope) => void
    h.api.songScope.mockReturnValue(new Promise((r) => (answer = r)))
    const dialog = open()
    expect(within(dialog).getByText('Title s1')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Loading')).toBeInTheDocument()
    await act(async () => answer(scope()))
    expect(within(dialog).getByRole('status')).toHaveTextContent('Only in your library')
    expect(within(dialog).queryByLabelText('Loading')).toBeNull()
  })

  it.each<[string, SongScope, string, string | null]>([
    ['mine, not shared', scope(), 'Only in your library', 'Added by you on Dec 3, 2026'],
    ['everybody\'s, by somebody', everyone({ mine: false, addedBy: marta, canShare: false }), "In everybody's library", 'Added by Marta on Dec 3, 2026'],
    ['taken from somebody', scope({ mine: false, addedBy: marta, canShare: false }), 'In your library', 'Added by Marta on Dec 3, 2026'],
    ['not in mine', scope({ inLibrary: false, mine: false, addedBy: null, canShare: false, canRemove: false }), 'Not in your library', 'Added on Dec 3, 2026'],
    ['from before', everyone({ mine: false, addedBy: null, addedAt: null, canShare: false }), "In everybody's library", null]
  ])('%s', async (_name, s, title, by) => {
    h.api.songScope.mockResolvedValue(s)
    const dialog = open()
    expect(await within(dialog).findByText(title)).toBeInTheDocument()
    if (by) expect(within(dialog).getByText(by)).toBeInTheDocument()
    else expect(within(dialog).queryByText(/^Added/)).toBeNull()
    expect(within(dialog).queryAllByRole('switch')).toHaveLength(s.canShare ? 1 : 0)
    expect(within(dialog).queryAllByRole('button', { name: 'Add to my library' })).toHaveLength(s.inLibrary ? 0 : 1)
    expect(within(dialog).queryAllByRole('button', { name: 'Take out of my library' })).toHaveLength(s.canRemove ? 1 : 0)
  })

  it('shares and stops sharing', async () => {
    h.api.songScope.mockResolvedValue(scope())
    h.api.setSongShared.mockImplementation(async (_id: string, on: boolean) => (on ? everyone() : scope()))
    open()
    await userEvent.click(await shareSwitch())
    expect(h.api.setSongShared).toHaveBeenLastCalledWith('s1', true)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("In everybody's library"))
    await userEvent.click(await shareSwitch())
    expect(h.api.setSongShared).toHaveBeenLastCalledWith('s1', false)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Only in your library'))
  })

  it.each([
    ['forbidden', 403, 'Only whoever added this song can change that.'],
    ['not_yours', 409, 'This song was here before each account had its own library']
  ])('says why sharing is refused (%s) and goes back', async (code, status, text) => {
    h.api.songScope.mockResolvedValue(scope())
    h.api.setSongShared.mockRejectedValue(refused(code, status))
    open()
    await userEvent.click(await shareSwitch())
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(await shareSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(h.api.songScope).toHaveBeenCalledTimes(2)
  })

  it('adds it to my library and refreshes what is on screen', async () => {
    h.api.songScope.mockResolvedValue(scope({ inLibrary: false, mine: false, addedBy: marta, canShare: false, canRemove: false }))
    h.api.addSongToLibrary.mockResolvedValue(undefined)
    const stale = vi.fn()
    const off = resources.subscribe('library:songs', stale)
    open()
    await userEvent.click(await screen.findByRole('button', { name: 'Add to my library' }))
    expect(h.api.addSongToLibrary).toHaveBeenCalledWith('s1')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(stale).toHaveBeenCalled()
    expect(toasts()).toEqual(['"Title s1" added to your library'])
    off()
  })

  it('takes it out after asking, saying the file stays, and drops the like', async () => {
    h.api.songScope.mockResolvedValue(scope())
    h.api.removeSongFromLibrary.mockResolvedValue(undefined)
    useLikes.setState({ overrides: { s1: true } })
    open()
    await userEvent.click(await screen.findByRole('button', { name: 'Take out of my library' }))
    const confirm = screen.getByRole('dialog', { name: 'Take “Title s1” out of your library?' })
    expect(confirm).toHaveTextContent('The file is not deleted.')
    expect(h.api.removeSongFromLibrary).not.toHaveBeenCalled()
    await userEvent.click(within(confirm).getByRole('button', { name: 'Take out' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(h.api.removeSongFromLibrary).toHaveBeenCalledWith('s1')
    expect(useLikes.getState().isLiked('s1', true)).toBe(false)
  })

  it('goes back from the question, and tells when it cannot be taken out', async () => {
    h.api.songScope.mockResolvedValue(scope())
    h.api.removeSongFromLibrary.mockRejectedValue(refused('shared'))
    open()
    await userEvent.click(await screen.findByRole('button', { name: 'Take out of my library' }))
    await userEvent.click(screen.getByRole('button', { name: 'Take out' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("It is in everybody's library, so it can't be taken out of yours.")
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByText('Only in your library')).toBeInTheDocument()
  })

  it('tells when the server cannot be reached and tries again', async () => {
    h.api.songScope.mockRejectedValueOnce(new ApiError('network', "Can't reach the server.")).mockResolvedValueOnce(scope())
    open()
    expect(await screen.findByText("Can't reach the server.")).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Only in your library')).toBeInTheDocument()
  })
})

describe('added by me', () => {
  it('lists the songs with date, source and whether they are shared, and plays from there', async () => {
    h.api.addedSongs.mockResolvedValue(page([song('a'), song('b', { shared: true, source: 'spotify' }), song('c', { source: null })]))
    render(<AddedPage />)
    const [a, b, c] = await screen.findAllByRole('listitem')
    expect(a).toHaveTextContent('Dec 3, 2026 · STREAM · Not shared')
    expect(b).toHaveTextContent('Dec 3, 2026 · Spotify · Shared with everybody')
    expect(within(b!).getByRole('switch')).toHaveAttribute('aria-checked', 'true')
    expect(c).toHaveTextContent('Dec 3, 2026 · Not shared')
    await userEvent.click(screen.getByRole('button', { name: 'Play Title b' }))
    expect(h.playTracks).toHaveBeenCalledWith([track('a'), track('b'), track('c')], 1, expect.objectContaining({ type: 'library', id: 'added' }))
  })

  it('shares a song from its switch without loading the list again', async () => {
    h.api.addedSongs.mockResolvedValue(page([song('a')]))
    h.api.setSongShared.mockResolvedValue(everyone())
    render(<AddedPage />)
    const toggle = await screen.findByRole('switch', { name: 'Share Title a with everybody' })
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(h.api.setSongShared).toHaveBeenCalledWith('a', true)
    expect(h.api.addedSongs).toHaveBeenCalledTimes(1)
  })

  it('puts the switch back when it fails', async () => {
    h.api.addedSongs.mockResolvedValue(page([song('a')]))
    h.api.setSongShared.mockRejectedValue(refused('forbidden', 403))
    render(<AddedPage />)
    const toggle = await screen.findByRole('switch')
    await userEvent.click(toggle)
    await waitFor(() => expect(toasts()).toEqual(['Only whoever added this song can change that.']))
    expect(toggle).toHaveAttribute('aria-checked', 'false')
  })

  it('believes the server again once the list is forgotten', () => {
    useSharedSongs.setState({ a: true })
    resources.invalidate('home')
    expect(useSharedSongs.getState()).toEqual({ a: true })
    resources.invalidate('library:')
    expect(useSharedSongs.getState()).toEqual({})
  })

  it('says it is empty, or what went wrong', async () => {
    h.api.addedSongs.mockResolvedValue(page([]))
    const { unmount } = render(<AddedPage />)
    expect(await screen.findByText("You haven't added any songs yet")).toBeInTheDocument()
    unmount()
    resources.clear()
    h.api.addedSongs.mockRejectedValue(new ApiError('network', 'No connection'))
    render(<AddedPage />)
    expect(await screen.findByText('No connection')).toBeInTheDocument()
  })

  it('is reached from the library, only with a server that has it', async () => {
    h.api.librarySongs.mockResolvedValue(page([]))
    const { unmount } = render(<LibraryPage />)
    await userEvent.click(await screen.findByRole('button', { name: 'Added by me' }))
    expect(useNav.getState().route).toEqual({ name: 'added' })
    unmount()
    server({})
    render(<LibraryPage />)
    expect(screen.queryByRole('button', { name: 'Added by me' })).toBeNull()
  })
})

describe('settings', () => {
  it('turns on sharing what I add and opens my songs', async () => {
    h.api.libraryPrefs.mockResolvedValue({ shareNew: false })
    h.api.saveLibraryPrefs.mockResolvedValue({ shareNew: true })
    render(<LibrarySettingsRows />)
    const toggle = screen.getByRole('switch', { name: 'Share what I add with everybody' })
    expect(toggle).toBeDisabled()
    await waitFor(() => expect(toggle).toBeEnabled())
    await userEvent.click(toggle)
    expect(h.api.saveLibraryPrefs).toHaveBeenCalledWith({ shareNew: true })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'See songs' }))
    expect(useNav.getState().route).toEqual({ name: 'added' })
  })

  it('goes back when it cannot be saved', async () => {
    h.api.libraryPrefs.mockResolvedValue({ shareNew: false })
    h.api.saveLibraryPrefs.mockRejectedValue(new ApiError('server', 'down'))
    render(<LibrarySettingsRows />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(toggle).toBeEnabled())
    await userEvent.click(toggle)
    await waitFor(() => expect(toasts()).toEqual(['down']))
    expect(toggle).toHaveAttribute('aria-checked', 'false')
  })
})
