import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { FriendsOverview, Profile, SocialSettings } from '@/api/types'
import { ApiError } from '@/api/errors'
import { useSession } from '@/services'
import { resources } from '@/lib/resource'
import { useNav } from '@/store/nav'
import { useSendSong } from '@/store/sendSong'
import { useUi } from '@/store/ui'
import { FriendsPage } from '@/pages/Friends'
import { PrivacyPage } from '@/pages/Privacy'
import { ProfilePage } from '@/pages/Profile'
import { AddFriendDialog, InviteDialog, SendSongHost } from '@/components/FriendDialogs'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: {
    friends: vi.fn(),
    receivedSongs: vi.fn(),
    friendsActivity: vi.fn(),
    socialSettings: vi.fn(),
    saveSocialSettings: vi.fn(),
    setPrivateSession: vi.fn(),
    markSongsRead: vi.fn(),
    deleteReceivedSong: vi.fn(),
    acceptFriend: vi.fn(),
    removeFriend: vi.fn(),
    takeBackRequest: vi.fn(),
    blockPerson: vi.fn(),
    askFriend: vi.fn(),
    myInvite: vi.fn(),
    friendInvite: vi.fn(),
    sendSong: vi.fn(),
    profile: vi.fn(),
    friendBlend: vi.fn()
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

const person = (id: string, name: string) => ({ id, name, avatar: [] })
const overview = (over: Partial<FriendsOverview> = {}): FriendsOverview => ({ friends: [], received: [], sent: [], blocked: [], unreadSongs: 0, ...over })
const settings = (over: Partial<SocialSettings> = {}): SocialSettings => ({ bio: '', showProfile: false, showNow: false, showTop: false, showActivity: false, privateUntil: null, ...over })
const profile = (over: Partial<Profile> = {}): Profile => ({ ...person('f1', 'Marta'), bio: '', playlists: [], ...over }) as Profile
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  h.playTracks.mockClear()
  resources.clear()
  useNav.getState().reset()
  useSendSong.getState().close()
  useUi.setState({ toasts: [] } as never)
  useSession.setState({ server: { name: 'x', version: '2', apiVersion: 1, capabilities: { social: true } } } as never)
  h.api.friends.mockResolvedValue(overview())
  h.api.receivedSongs.mockResolvedValue([])
  h.api.friendsActivity.mockResolvedValue([])
  h.api.socialSettings.mockResolvedValue(settings())
  h.api.markSongsRead.mockResolvedValue(undefined)
  h.api.myInvite.mockResolvedValue({ url: 'https://music.example/app/?amigo=abc' })
})

describe('friends page', () => {
  it('invites to add somebody when there is nobody', async () => {
    render(<FriendsPage />)
    expect(await screen.findByText('Music is better with friends')).toBeInTheDocument()
    await userEvent.click(screen.getAllByRole('button', { name: 'Add friend' })[0]!)
    expect(await screen.findByRole('dialog', { name: 'Add friend' })).toBeInTheDocument()
  })

  it('plays what a friend is listening to and opens their profile', async () => {
    h.api.friends.mockResolvedValue(overview({ friends: [{ ...person('f1', 'Marta'), now: track('s1') }, person('f2', 'Leo')] }))
    render(<FriendsPage />)
    await userEvent.click(await screen.findByRole('button', { name: `Play ${track('s1').title}` }))
    expect(h.playTracks).toHaveBeenCalledWith([track('s1')], 0, expect.objectContaining({ type: 'tracks' }))
    await userEvent.click(screen.getByRole('button', { name: /Marta/ }))
    expect(useNav.getState().route).toEqual({ name: 'profile', id: 'f1' })
    expect(screen.getByText('Leo')).toBeInTheDocument()
  })

  it('accepts or declines a request and asks for the friends again', async () => {
    h.api.friends.mockResolvedValue(overview({ received: [{ ...person('f3', 'Hugo'), at: ago(5) }] }))
    h.api.acceptFriend.mockResolvedValue(undefined)
    h.api.removeFriend.mockResolvedValue(undefined)
    render(<FriendsPage />)
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(h.api.acceptFriend).toHaveBeenCalledWith('f3')
    await waitFor(() => expect(h.api.friends).toHaveBeenCalledTimes(2))
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(h.api.removeFriend).toHaveBeenCalledWith('f3')
  })

  it('says what went wrong when a request cannot be answered', async () => {
    h.api.friends.mockResolvedValue(overview({ received: [{ ...person('f3', 'Hugo'), at: ago(5) }] }))
    h.api.acceptFriend.mockRejectedValue(new ApiError('server', 'Too many friends'))
    render(<FriendsPage />)
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(useUi.getState().toasts).toHaveLength(1))
  })

  it('marks the songs received as seen, once, and keeps them on screen', async () => {
    h.api.friends.mockResolvedValue(overview({ friends: [person('f1', 'Marta')], unreadSongs: 1 }))
    h.api.receivedSongs.mockResolvedValue([{ id: 'm1', person: person('f1', 'Marta'), track: track('s9'), note: 'For you', at: ago(120) }])
    render(<FriendsPage />)
    expect(await screen.findByText(': For you')).toBeInTheDocument()
    await waitFor(() => expect(h.api.markSongsRead).toHaveBeenCalledTimes(1))
    expect(resources.peek<FriendsOverview>('friends:overview')?.unreadSongs).toBe(0)
    expect(screen.getByText(track('s9').title)).toBeInTheDocument()
  })
})

describe('privacy', () => {
  it('shows everything off and saves one thing at a time', async () => {
    h.api.saveSocialSettings.mockResolvedValue(settings({ showNow: true }))
    render(<PrivacyPage />)
    const all = await screen.findAllByRole('switch')
    expect(all).toHaveLength(5)
    for (const s of all) expect(s).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(all[1]!)
    expect(h.api.saveSocialSettings).toHaveBeenCalledWith({ showNow: true })
    await waitFor(() => expect(all[1]).toHaveAttribute('aria-checked', 'true'))
    expect(all[0]).toHaveAttribute('aria-checked', 'false')
  })

  it('goes back to what the server has when saving fails', async () => {
    h.api.saveSocialSettings.mockRejectedValue(new ApiError('server', 'down'))
    render(<PrivacyPage />)
    const [first] = await screen.findAllByRole('switch')
    await userEvent.click(first!)
    await waitFor(() => expect(useUi.getState().toasts).toHaveLength(1))
    expect(first).toHaveAttribute('aria-checked', 'false')
  })

  it('starts and ends a private session', async () => {
    h.api.setPrivateSession.mockImplementation(async (on: boolean) => settings({ privateUntil: on ? new Date(Date.now() + 3_600_000).toISOString() : null }))
    render(<PrivacyPage />)
    const session = (await screen.findAllByRole('switch')).at(-1)!
    await userEvent.click(session)
    expect(h.api.setPrivateSession).toHaveBeenLastCalledWith(true)
    await waitFor(() => expect(session).toHaveAttribute('aria-checked', 'true'))
    await userEvent.click(session)
    expect(h.api.setPrivateSession).toHaveBeenLastCalledWith(false)
  })
})

describe('profile', () => {
  it('has the match and plays a mix of both', async () => {
    h.api.profile.mockResolvedValue(profile({ match: { percent: 43, artists: ['Nova'] } }))
    h.api.friendBlend.mockResolvedValue([track('b1'), track('b2')])
    render(<ProfilePage id="f1" />)
    expect(await screen.findByText('43 %')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /mix/i }))
    await waitFor(() => expect(h.playTracks).toHaveBeenCalledWith([track('b1'), track('b2')], 0, expect.objectContaining({ id: 'blend:f1' })))
  })

  it('asks before removing or blocking somebody, and leaves the page', async () => {
    h.api.profile.mockResolvedValue(profile())
    h.api.blockPerson.mockResolvedValue(undefined)
    useNav.getState().go({ name: 'friends' })
    useNav.getState().go({ name: 'profile', id: 'f1' })
    render(<ProfilePage id="f1" />)
    await userEvent.click(await screen.findByRole('button', { name: 'More options' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Block' }))
    expect(h.api.blockPerson).not.toHaveBeenCalled()
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Block' }))
    expect(h.api.blockPerson).toHaveBeenCalledWith('f1', true)
    await waitFor(() => expect(useNav.getState().route).toEqual({ name: 'friends' }))
  })

  it('tells me when nobody can see mine, without offering to remove myself', async () => {
    h.api.profile.mockResolvedValue(profile({ me: true }))
    render(<ProfilePage id="me" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Choose what they see' }))
    expect(useNav.getState().route).toEqual({ name: 'privacy' })
    expect(screen.queryByRole('button', { name: 'More options' })).not.toBeInTheDocument()
  })
})

describe('dialogs', () => {
  it('asks by user name without saying whether it exists', async () => {
    h.api.askFriend.mockResolvedValue(undefined)
    render(<AddFriendDialog onClose={() => undefined} />)
    await userEvent.type(screen.getByRole('textbox', { name: 'By user name' }), ' leo {Enter}')
    expect(h.api.askFriend).toHaveBeenCalledWith({ username: 'leo' })
    expect(await screen.findByRole('status')).toHaveTextContent('leo')
    expect(await screen.findByDisplayValue('https://music.example/app/?amigo=abc')).toBeInTheDocument()
  })

  it('opens the profile when the link is of a friend already', async () => {
    h.api.friendInvite.mockResolvedValue({ ...person('f1', 'Marta'), friend: true, me: false })
    const close = vi.fn()
    render(<InviteDialog token="abc" onClose={close} />)
    await waitFor(() => expect(close).toHaveBeenCalled())
    expect(useNav.getState().route).toEqual({ name: 'profile', id: 'f1' })
    expect(h.api.askFriend).not.toHaveBeenCalled()
  })

  it('never asks somebody just by opening their link', async () => {
    h.api.friendInvite.mockResolvedValue({ ...person('f4', 'Sara'), friend: false, me: false })
    h.api.askFriend.mockResolvedValue(undefined)
    render(<InviteDialog token="abc" onClose={() => undefined} />)
    const ask = await screen.findByRole('button', { name: 'Ask to be friends' })
    expect(h.api.askFriend).not.toHaveBeenCalled()
    await userEvent.click(ask)
    expect(h.api.askFriend).toHaveBeenCalledWith({ invite: 'abc' })
  })

  it('sends a song with a note, the friend it was opened from first', async () => {
    h.api.friends.mockResolvedValue(overview({ friends: [person('f1', 'Marta'), person('f2', 'Leo')] }))
    h.api.sendSong.mockResolvedValue(undefined)
    render(<SendSongHost />)
    act(() => useSendSong.getState().open(track('s1'), 'f2'))
    const items = await screen.findAllByRole('listitem')
    expect(items[0]).toHaveTextContent('Leo')
    await userEvent.type(screen.getByRole('textbox'), ' Listen ')
    await userEvent.click(within(items[0]!).getByRole('button'))
    expect(h.api.sendSong).toHaveBeenCalledWith('f2', 's1', 'Listen')
    await waitFor(() => expect(within(items[0]!).getByRole('button')).toBeDisabled())
    expect(within(items[1]!).getByRole('button')).toBeEnabled()
  })
})
