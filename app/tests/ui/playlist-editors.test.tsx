import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PlaylistDetail } from '@/api/types'
import { ApiError } from '@/api/errors'
import { useSession } from '@/services'
import { resources } from '@/lib/resource'
import { useUi } from '@/store/ui'
import { useNav } from '@/store/nav'
import { PlaylistPage } from '@/pages/Playlist'
import { AddToPlaylistDialog } from '@/components/Playlists'
import { TrackList } from '@/components/TrackList'
import { track, tracks } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: {
    libraryPlaylists: vi.fn(),
    playlist: vi.fn(),
    playlistEditors: vi.fn(),
    addPlaylistEditor: vi.fn(),
    removePlaylistEditor: vi.fn(),
    friends: vi.fn(),
    addToPlaylist: vi.fn()
  }
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'me', username: 'demo' } }, server: null as unknown }))
  const usePlayer = create(() => ({ queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null }, status: 'idle' }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: { kind: 'web' }, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})

const ALL = { playlists: true, social: true, openPlaylists: true, playlistSharing: true, playlistEditors: true }
const connect = (capabilities: Record<string, boolean>): void => useSession.setState({ server: { name: 'x', version: '2.1', apiVersion: 1, capabilities } } as never)
const person = (id: string, name: string) => ({ id, name, avatar: [] })
const me = person('me', 'Demo')
const marta = person('f1', 'Marta')
const leo = person('f2', 'Leo')

const mine = (over: Partial<PlaylistDetail> = {}): PlaylistDetail => ({
  id: 'p1', name: 'Road trip', artwork: [], owner: { id: 'me', name: 'Demo' }, role: 'owner', editable: true, manageable: true,
  onProfile: false, open: false, public: false, tracks: tracks(3), ...over
})
/** Marta's playlist, that I may fill. */
const theirs = (over: Partial<PlaylistDetail> = {}): PlaylistDetail =>
  mine({ owner: { id: 'f1', name: 'Marta' }, role: 'editor', manageable: false, editors: 1, onProfile: undefined, open: undefined, public: undefined, ...over })
const toasts = (): string[] => useUi.getState().toasts.map((t) => t.message)
const friends = (list: unknown[]) => ({ friends: list, received: [], sent: [], blocked: [], unreadSongs: 0 })
const menu = async (): Promise<string[]> => {
  await userEvent.click(await screen.findByRole('button', { name: 'Playlist options' }))
  return screen.getAllByRole('menuitem').map((i) => i.textContent ?? '')
}
const openDialog = async (): Promise<HTMLElement> => {
  render(<PlaylistPage id="p1" />)
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Who can add songs' }))
  return screen.getByRole('dialog', { name: 'Who can add songs' })
}

beforeEach(() => {
  Element.prototype.scrollTo = function scrollTo(): void {} as never
  Object.values(h.api).forEach((f) => f.mockReset())
  resources.clear()
  useUi.setState({ toasts: [] })
  useNav.getState().reset()
  connect(ALL)
  useSession.setState({ session: { user: { id: 'me', username: 'demo' } } } as never)
  h.api.playlist.mockResolvedValue(mine())
  h.api.playlistEditors.mockResolvedValue({ owner: me, editors: [] })
  h.api.friends.mockResolvedValue(friends([marta, leo]))
})

describe('who can add songs', () => {
  it('lets a friend in and out, and reloads the playlist when it closes', async () => {
    h.api.addPlaylistEditor.mockResolvedValue(undefined)
    h.api.removePlaylistEditor.mockResolvedValue(undefined)
    const d = await openDialog()
    await userEvent.click(await within(d).findByRole('button', { name: 'Let Leo add songs' }))
    expect(h.api.addPlaylistEditor).toHaveBeenCalledWith('p1', 'f2')
    const out = await within(d).findByRole('button', { name: 'Remove Leo from the playlist' })
    // Nobody changes places while it is open.
    expect(within(d).getAllByRole('listitem').map((li) => /Marta|Leo/.exec(li.textContent ?? '')![0])).toEqual(['Marta', 'Leo'])
    await userEvent.click(out)
    expect(h.api.removePlaylistEditor).toHaveBeenCalledWith('p1', 'f2')
    await within(d).findByRole('button', { name: 'Let Leo add songs' })
    expect(h.api.playlist).toHaveBeenCalledTimes(1)
    await userEvent.click(within(d).getByRole('button', { name: /close/i }))
    await waitFor(() => expect(h.api.playlist).toHaveBeenCalledTimes(2))
  })

  it('says when there is no room for more, and any other error', async () => {
    const full = new ApiError('bad_request', 'raw text', 409)
    full.serverCode = 'limit_reached'
    h.api.addPlaylistEditor.mockRejectedValueOnce(full).mockRejectedValueOnce(new ApiError('not_found', 'Not your friend'))
    const d = await openDialog()
    const add = await within(d).findByRole('button', { name: 'Let Marta add songs' })
    await userEvent.click(add)
    await waitFor(() => expect(toasts()).toEqual(['Up to 20 people can add songs.']))
    await userEvent.click(add)
    await waitFor(() => expect(toasts()).toContain('Not your friend'))
    expect(within(d).queryByText('Adds songs')).toBeNull()
  })

  it('sends to Friends when there are none', async () => {
    h.api.friends.mockResolvedValue(friends([]))
    const d = await openDialog()
    expect(await within(d).findByText('You have no friends here yet.')).toBeInTheDocument()
    await userEvent.click(within(d).getByRole('button', { name: 'Go to Friends' }))
    expect(useNav.getState().route).toEqual({ name: 'friends' })
  })

  it('is not offered to a limited account with nobody to take out', async () => {
    useSession.setState({ session: { user: { id: 'me', username: 'demo', limited: true } } } as never)
    render(<PlaylistPage id="p1" />)
    expect(await menu()).not.toContain('Who can add songs')
  })

  it('is not offered by a server without it', async () => {
    connect({ playlists: true, social: true })
    render(<PlaylistPage id="p1" />)
    expect(await menu()).not.toContain('Who can add songs')
    expect(h.api.playlistEditors).not.toHaveBeenCalled()
  })
})

describe('as an editor', () => {
  beforeEach(() => {
    h.api.playlist.mockResolvedValue(theirs())
    h.api.playlistEditors.mockResolvedValue({ owner: marta, editors: [me] })
  })

  it('may change the songs, but not rename, delete or share', async () => {
    render(<PlaylistPage id="p1" />)
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Who can see it/ })).toBeNull()
    expect(await screen.findByRole('img', { name: 'Filled by Marta and Demo' })).toBeInTheDocument()
    expect(await menu()).toEqual(['Add all to another playlist', 'Leave this playlist'])
  })

  it('leaves after confirming, and goes back to the Library', async () => {
    h.api.removePlaylistEditor.mockResolvedValue(undefined)
    render(<PlaylistPage id="p1" />)
    await menu()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Leave this playlist' }))
    const d = screen.getByRole('dialog', { name: 'Leave “Road trip”?' })
    expect(h.api.removePlaylistEditor).not.toHaveBeenCalled()
    await userEvent.click(within(d).getByRole('button', { name: 'Leave' }))
    await waitFor(() => expect(useNav.getState().route).toEqual({ name: 'library', tab: 'playlists' }))
    expect(h.api.removePlaylistEditor).toHaveBeenCalledWith('p1', 'me')
  })

  it('stays and reads why when leaving fails', async () => {
    h.api.removePlaylistEditor.mockRejectedValue(new ApiError('server', 'Broken'))
    render(<PlaylistPage id="p1" />)
    await menu()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Leave this playlist' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Leave' }))
    expect(await screen.findByText('Broken')).toBeInTheDocument()
    expect(useNav.getState().route).toEqual({ name: 'home' })
  })

  it('finds it among the playlists to add to, with whose it is', async () => {
    h.api.libraryPlaylists.mockResolvedValue({ items: [{ ...theirs(), trackCount: 3 }, { id: 'x', name: 'Not mine', artwork: [], editable: false }], offset: 0, limit: 50, total: 2 })
    render(<AddToPlaylistDialog tracks={[track('n1')]} label="n1" onClose={() => undefined} />)
    expect(await screen.findByText('By Marta, 3 songs')).toBeInTheDocument()
    expect(screen.queryByText('Not mine')).toBeNull()
  })
})

it('lets whoever manages an older playlist, sent without the new fields, do everything', async () => {
  connect({ playlists: true })
  h.api.playlist.mockResolvedValue(mine({ role: undefined, manageable: undefined, open: undefined, onProfile: undefined, public: undefined }))
  render(<PlaylistPage id="p1" />)
  expect(await menu()).toEqual(['Add all to another playlist', 'Edit details', 'Delete playlist'])
})

describe('who added each song', () => {
  const list = [{ ...track('t0'), addedBy: marta }, { ...track('t1'), addedBy: leo }, track('t2')]

  it('is on the row of a playlist that several people fill', async () => {
    h.api.playlist.mockResolvedValue(mine({ editors: 1, tracks: list }))
    render(<PlaylistPage id="p1" />)
    expect(await screen.findByRole('img', { name: 'Added by Marta' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Added by Leo' })).toBeInTheDocument()
    expect(screen.getAllByRole('img', { name: /^Added by/ })).toHaveLength(2)
  })

  it('is not in any other list', () => {
    render(<TrackList tracks={list} context={{ type: 'tracks', id: 'q', name: 'q' }} />)
    expect(screen.queryByRole('img', { name: /^Added by/ })).toBeNull()
  })
})
