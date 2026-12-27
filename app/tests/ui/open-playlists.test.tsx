import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { OpenPlaylist, PlaylistDetail } from '@/api/types'
import { ApiError } from '@/api/errors'
import { useSession } from '@/services'
import { resources } from '@/lib/resource'
import { useUi } from '@/store/ui'
import { useNav } from '@/store/nav'
import { PlaylistPage } from '@/pages/Playlist'
import { OpenPlaylistsPage } from '@/pages/OpenPlaylists'
import { LibraryPage } from '@/pages/Library'
import { FriendsPage } from '@/pages/Friends'
import { tracks } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: {
    libraryPlaylists: vi.fn(),
    playlist: vi.fn(),
    publishPlaylist: vi.fn(),
    setPlaylistOpen: vi.fn(),
    sharePlaylist: vi.fn(),
    openPlaylists: vi.fn(),
    followPlaylist: vi.fn(),
    socialSettings: vi.fn(),
    friends: vi.fn(),
    receivedSongs: vi.fn(),
    friendsActivity: vi.fn()
  }
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'me', username: 'demo' } } as unknown, server: null as unknown }))
  const usePlayer = create(() => ({ queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null }, status: 'idle' }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: { kind: 'web' }, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})

const ALL = { playlists: true, social: true, openPlaylists: true, playlistSharing: true, playlistEditors: true }
const connect = (capabilities: Record<string, boolean>, user: Record<string, unknown> = {}): void =>
  useSession.setState({ server: { name: 'x', version: '2.1', apiVersion: 1, capabilities }, session: { user: { id: 'me', username: 'demo', ...user } } } as never)

const mine = (over: Partial<PlaylistDetail> = {}): PlaylistDetail => ({
  id: 'p1', name: 'Road trip', artwork: [], owner: { id: 'me', name: 'Demo' }, role: 'owner', editable: true, manageable: true,
  onProfile: false, open: false, public: false, tracks: tracks(3), ...over
})
const listed = (id: string, over: Partial<OpenPlaylist> = {}): OpenPlaylist => ({
  id, name: `List ${id}`, artwork: [], trackCount: 12, owner: { id: 'f1', name: 'Marta' }, role: 'viewer', open: true, followed: false, openedAt: '2026-12-27T10:00:00Z', ...over
})
const page = <T,>(items: T[], total = items.length, offset = 0) => ({ items, offset, limit: 50, total })
const toasts = (): string[] => useUi.getState().toasts.map((t) => t.message)
let reachEnd: () => void = () => undefined

beforeEach(() => {
  Element.prototype.scrollTo = function scrollTo(): void {} as never
  Object.values(h.api).forEach((f) => f.mockReset())
  resources.clear()
  useUi.setState({ toasts: [] })
  useNav.getState().reset()
  connect(ALL)
  h.api.playlist.mockResolvedValue(mine())
  h.api.libraryPlaylists.mockResolvedValue(page([]))
  h.api.socialSettings.mockResolvedValue({ showProfile: true })
  h.api.friends.mockResolvedValue({ friends: [], received: [], sent: [], blocked: [], unreadSongs: 0 })
  h.api.receivedSongs.mockResolvedValue([])
  h.api.friendsActivity.mockResolvedValue([])
  globalThis.IntersectionObserver = class {
    constructor(fn: (e: { isIntersecting: boolean }[]) => void) {
      reachEnd = () => fn([{ isIntersecting: true }])
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): [] {
      return []
    }
  } as never
})

describe('who can see a playlist', () => {
  const openDialog = async (): Promise<HTMLElement> => {
    render(<PlaylistPage id="p1" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Who can see it' }))
    return screen.getByRole('dialog', { name: 'Who can see it' })
  }
  const state = (d: HTMLElement): (string | null)[] => within(d).getAllByRole('switch').map((s) => s.getAttribute('aria-checked'))

  it('has three switches, each independent of the others', async () => {
    h.api.publishPlaylist.mockResolvedValue({})
    h.api.setPlaylistOpen.mockResolvedValue({})
    h.api.sharePlaylist.mockResolvedValue({ public: true, shareUrl: 'https://music.example/lista/abc' })
    const d = await openDialog()
    expect(state(d)).toEqual(['false', 'false', 'false'])
    expect(within(d).getByRole('img', { name: 'As it is now' })).toBeInTheDocument()

    await userEvent.click(within(d).getByRole('switch', { name: 'Everyone on this server' }))
    await waitFor(() => expect(resources.peek<PlaylistDetail>('playlist:p1')).toMatchObject({ open: true, onProfile: false, public: false }))
    expect(h.api.setPlaylistOpen).toHaveBeenCalledWith('p1', true)
    expect(state(d)).toEqual(['false', 'true', 'false'])
    expect(within(d).queryByRole('img', { name: 'As it is now' })).toBeNull()

    await userEvent.click(within(d).getByRole('switch', { name: 'Friends, on your profile' }))
    await userEvent.click(within(d).getByRole('switch', { name: 'Anyone with the link' }))
    expect(await within(d).findByRole('textbox', { name: 'Playlist link' })).toHaveValue('https://music.example/lista/abc')
    expect(h.api.publishPlaylist).toHaveBeenCalledWith('p1', true)
    expect(state(d)).toEqual(['true', 'true', 'true'])
  })

  it('makes it private again by turning off only what was on', async () => {
    h.api.playlist.mockResolvedValue(mine({ open: true, onProfile: true }))
    h.api.publishPlaylist.mockResolvedValue({})
    h.api.setPlaylistOpen.mockResolvedValue({})
    const d = await openDialog()
    await userEvent.click(within(d).getByRole('button', { name: 'Make private' }))
    await waitFor(() => expect(resources.peek<PlaylistDetail>('playlist:p1')).toMatchObject({ open: false, onProfile: false }))
    expect(h.api.publishPlaylist).toHaveBeenCalledWith('p1', false)
    expect(h.api.setPlaylistOpen).toHaveBeenCalledWith('p1', false)
    expect(h.api.sharePlaylist).not.toHaveBeenCalled()
  })

  it('goes back and says why when the server refuses', async () => {
    h.api.setPlaylistOpen.mockRejectedValue(new ApiError('forbidden', 'Not allowed'))
    const d = await openDialog()
    await userEvent.click(within(d).getByRole('switch', { name: 'Everyone on this server' }))
    await waitFor(() => expect(toasts()).toEqual(['Not allowed']))
    expect(state(d)).toEqual(['false', 'false', 'false'])
  })

  it('warns that friends see nothing while the profile is hidden', async () => {
    h.api.playlist.mockResolvedValue(mine({ onProfile: true }))
    h.api.socialSettings.mockResolvedValue({ showProfile: false })
    const d = await openDialog()
    await userEvent.click(await within(d).findByRole('button', { name: 'Choose what they see' }))
    expect(useNav.getState().route).toEqual({ name: 'privacy' })
  })

  it('says it on the page, to its owner only', async () => {
    h.api.playlist.mockResolvedValue(mine({ open: true, public: true }))
    const { unmount } = render(<PlaylistPage id="p1" />)
    expect(await screen.findByRole('button', { name: 'Who can see it: Public here, By link' })).toBeInTheDocument()
    unmount()
    resources.clear()
    h.api.playlist.mockResolvedValue(mine())
    const second = render(<PlaylistPage id="p1" />)
    expect(await screen.findByRole('button', { name: 'Who can see it: Private' })).toBeInTheDocument()
    second.unmount()
    resources.clear()
    h.api.playlist.mockResolvedValue(mine({ owner: { id: 'f1', name: 'Marta' }, role: 'viewer', editable: false, manageable: false, onProfile: undefined, public: undefined, open: true, followed: false }))
    render(<PlaylistPage id="p1" />)
    await screen.findByRole('heading', { name: 'Road trip' })
    expect(screen.queryByRole('button', { name: /Who can see it/ })).toBeNull()
  })

  it('offers an administrator only the link of a playlist that is not theirs', async () => {
    h.api.playlist.mockResolvedValue(mine({ owner: { id: 'f1', name: 'Marta' }, role: 'viewer', onProfile: undefined, open: true }))
    const d = await openDialog()
    expect(within(d).getAllByRole('switch').map((s) => s.getAttribute('aria-label'))).toEqual(['Anyone with the link'])
    expect(within(d).queryByText('Only you')).toBeNull()
  })

  it('is not offered without any of the capabilities, nor to a limited account', async () => {
    connect({ playlists: true })
    const { unmount } = render(<PlaylistPage id="p1" />)
    await screen.findByRole('heading', { name: 'Road trip' })
    expect(screen.queryByRole('button', { name: /Who can see it/ })).toBeNull()
    unmount()
    connect({ ...ALL, playlistSharing: false }, { limited: true })
    render(<PlaylistPage id="p1" />)
    await screen.findByRole('heading', { name: 'Road trip' })
    expect(screen.queryByRole('button', { name: /Who can see it/ })).toBeNull()
  })

  it('works with an older server that only has links and sends no role', async () => {
    connect({ playlists: true, playlistSharing: true })
    h.api.playlist.mockResolvedValue(mine({ role: undefined, manageable: undefined, open: undefined, onProfile: undefined }))
    const d = await openDialog()
    expect(state(d)).toEqual(['false'])
    expect(within(d).getByText('Only you')).toBeInTheDocument()
  })
})

describe('public playlists', () => {
  it('lists them with owner and songs, and adds one to the library with undo', async () => {
    h.api.openPlaylists.mockResolvedValue(page([listed('a'), listed('b', { owner: { id: 'me', name: 'Demo' }, role: 'owner', followed: undefined })]))
    h.api.followPlaylist.mockResolvedValue(undefined)
    render(<OpenPlaylistsPage />)
    expect(await screen.findByRole('button', { name: /^List a ?By Marta ?, 12 songs$/ })).toBeInTheDocument()
    expect(screen.getByText('Yours')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add List b to my library' })).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Add List a to my library' }))
    expect(h.api.followPlaylist).toHaveBeenCalledWith('a', true)
    expect(await screen.findByRole('button', { name: 'Remove List a from my library' })).toBeInTheDocument()
    await waitFor(() => expect(useUi.getState().toasts[0]?.action?.label).toBe('Undo'))
    useUi.getState().toasts[0]!.action!.run()
    expect(await screen.findByRole('button', { name: 'Add List a to my library' })).toBeInTheDocument()
    expect(h.api.followPlaylist).toHaveBeenLastCalledWith('a', false)
    expect(h.api.openPlaylists).toHaveBeenCalledTimes(1)
  })

  it('puts the button back and says why when it cannot be added', async () => {
    h.api.openPlaylists.mockResolvedValue(page([listed('a')]))
    h.api.followPlaylist.mockRejectedValue(new ApiError('not_found', 'It is no longer public'))
    render(<OpenPlaylistsPage />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add List a to my library' }))
    await waitFor(() => expect(toasts()).toEqual(['It is no longer public']))
    expect(screen.getByRole('button', { name: 'Add List a to my library' })).toBeInTheDocument()
  })

  it('asks for the next page at the end', async () => {
    const all = Array.from({ length: 60 }, (_, i) => listed(`n${i}`))
    h.api.openPlaylists.mockImplementation(async (offset: number, limit: number) => page(all.slice(offset, offset + limit), 60, offset))
    render(<OpenPlaylistsPage />)
    await screen.findByText('List n0')
    reachEnd()
    expect(await screen.findByText('List n59')).toBeInTheDocument()
    expect(h.api.openPlaylists.mock.calls.map((c) => c[0])).toEqual([0, 50])
  })

  it('explains how to make one public when there is none', async () => {
    h.api.openPlaylists.mockResolvedValue(page([]))
    render(<OpenPlaylistsPage />)
    expect(await screen.findByText(/turn on “Everyone on this server”/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Go to your playlists' }))
    expect(useNav.getState().route).toEqual({ name: 'library', tab: 'playlists' })
  })

  it('shows an error that can be retried', async () => {
    h.api.openPlaylists.mockRejectedValueOnce(new ApiError('server', 'Broken')).mockResolvedValue(page([listed('a')]))
    render(<OpenPlaylistsPage />)
    expect(await screen.findByText('Broken')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /try again|retry/i }))
    expect(await screen.findByText('List a')).toBeInTheDocument()
  })

  it('is reached from the Library and from Friends, only on a server that has them', async () => {
    const library = render(<LibraryPage tab="playlists" />)
    await userEvent.click(screen.getByRole('button', { name: /Public playlists/ }))
    expect(useNav.getState().route).toEqual({ name: 'openPlaylists' })
    library.unmount()
    useNav.getState().reset()
    const friends = render(<FriendsPage />)
    await userEvent.click(await screen.findByRole('button', { name: /Public playlists/ }))
    expect(useNav.getState().route).toEqual({ name: 'openPlaylists' })
    friends.unmount()
    connect({ playlists: true, social: true })
    render(<LibraryPage tab="playlists" />)
    render(<FriendsPage />)
    await screen.findByText('Music is better with friends')
    expect(screen.queryByRole('button', { name: /Public playlists/ })).toBeNull()
  })
})

describe('an open playlist of somebody else', () => {
  it('is saved from its page and can be undone', async () => {
    h.api.playlist.mockResolvedValue(mine({ owner: { id: 'f1', name: 'Marta' }, role: 'viewer', editable: false, manageable: false, open: true, followed: false }))
    h.api.followPlaylist.mockResolvedValue(undefined)
    render(<PlaylistPage id="p1" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save to your library' }))
    await waitFor(() => expect(useUi.getState().toasts[0]?.action?.label).toBe('Undo'))
    useUi.getState().toasts[0]!.action!.run()
    await waitFor(() => expect(h.api.followPlaylist.mock.calls).toEqual([['p1', true], ['p1', false]]))
    expect(await screen.findByRole('button', { name: 'Save to your library' })).toBeInTheDocument()
  })
})
