import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { FriendsOverview, TogetherOverview, TogetherRoom } from '@/api/types'
import { ApiError } from '@/api/errors'
import { useConnect, useSession, useTogether } from '@/services'
import { resources } from '@/lib/resource'
import { useUi } from '@/store/ui'
import { JoinTogetherDialog, TogetherBadge, TogetherButton, TogetherEntry, TogetherHost, TogetherInvites } from '@/components/Together'
import { TrackMenu } from '@/components/trackMenu'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: { friends: vi.fn(), together: vi.fn(), togetherInvite: vi.fn(), inviteTogether: vi.fn() },
  copy: vi.fn(async () => undefined)
}))

vi.mock('@/lib/shareText', async (original) => ({ ...(await original<object>()), copyText: h.copy }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'me', username: 'demo' } }, server: null as unknown }))
  const usePlayer = create(() => ({
    queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null },
    status: 'idle',
    play: vi.fn(),
    addNext: vi.fn(),
    addToQueue: vi.fn()
  }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: { kind: 'desktop' }, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})

const person = (id: string, name: string) => ({ id, name, avatar: [] })
const room = (over: Partial<TogetherRoom> = {}): TogetherRoom => ({
  code: 'code-123', host: person('ana', 'Ana'), people: [person('ana', 'Ana'), person('me', 'Me')], state: null, me: 'guest', url: 'https://x/app/?juntos=code-123', now: 0, ...over
})
const mine = (over: Partial<TogetherRoom> = {}): TogetherRoom => room({ host: person('me', 'Me'), people: [person('me', 'Me')], me: 'host', ...over })
const overview = (over: Partial<TogetherOverview> = {}): TogetherOverview => ({ room: null, invites: [], now: 0, ...over })
const invite = { code: 'code-123', host: person('ana', 'Ana'), listeners: 3 }

const actions = { host: vi.fn(async () => undefined), join: vi.fn(async (_code: string) => undefined), leave: vi.fn(), answer: vi.fn(), suggest: vi.fn(async () => undefined), show: vi.fn() }
const toasts = () => useUi.getState().toasts.map((t) => t.message)

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  Object.values(actions).forEach((f) => f.mockClear())
  h.copy.mockClear()
  resources.clear()
  useUi.setState({ toasts: [] })
  useConnect.setState({ remote: null } as never)
  useSession.setState({ server: { name: 'x', version: '2.1', apiVersion: 1, capabilities: { social: true, listenTogether: true } } } as never)
  useTogether.setState({ room: null, held: false, missing: false, suggestions: [], open: true, hide: () => useTogether.setState({ open: false }), ...actions } as never)
  h.api.together.mockResolvedValue(overview())
  h.api.friends.mockResolvedValue({ friends: [person('leo', 'Leo'), person('ana', 'Ana')], received: [], sent: [], blocked: [], unreadSongs: 0 } satisfies FriendsOverview)
})

describe('listening together', () => {
  it('shows nothing when the server does not have it', () => {
    useSession.setState({ server: { capabilities: { social: true } } } as never)
    const { container } = render(<><TogetherHost /><TogetherButton /><TogetherInvites /><TogetherEntry onOpen={() => undefined} /><TogetherBadge /></>)
    expect(container).toBeEmptyDOMElement()
    expect(h.api.together).not.toHaveBeenCalled()
  })

  it('opens a group', async () => {
    render(<TogetherHost />)
    await userEvent.click(screen.getByRole('button', { name: 'Start' }))
    expect(actions.host).toHaveBeenCalledOnce()
  })

  it('goes back to the group left open', async () => {
    h.api.together.mockResolvedValue(overview({ room: room() }))
    render(<TogetherHost />)
    await userEvent.click(await screen.findByRole('button', { name: 'Go back to the group' }))
    expect(actions.join).toHaveBeenCalledWith('code-123')
  })

  it('says why it can not be while controlling another device', () => {
    useConnect.setState({ remote: { name: 'PC' } } as never)
    render(<TogetherHost />)
    expect(screen.getByRole('status')).toHaveTextContent('You are controlling PC from here')
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled()
  })

  it('joins from an invitation, and tells when it is over', async () => {
    h.api.together.mockResolvedValue(overview({ invites: [invite] }))
    actions.join.mockRejectedValueOnce(Object.assign(new ApiError('not_found', 'x', 404), { serverCode: 'together_ended' }))
    render(<TogetherInvites />)
    expect(await screen.findByText('3 people listening')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Join Ana' }))
    await waitFor(() => expect(toasts()).toEqual(['This group is no longer open']))
    await userEvent.click(await screen.findByRole('button', { name: 'Join Ana' }))
    expect(actions.join).toHaveBeenCalledTimes(2)
  })

  it('the host invites friends, copies the link, answers suggestions and ends it', async () => {
    h.api.inviteTogether.mockResolvedValue(undefined)
    useTogether.setState({ room: mine({ people: [person('me', 'Me'), person('ana', 'Ana')] }), suggestions: [{ id: 7, track: track('x'), person: person('ana', 'Ana') }] } as never)
    render(<TogetherHost />)
    expect(screen.getByText('Me (you)')).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Invite Leo' }))
    expect(h.api.inviteTogether).toHaveBeenCalledWith('code-123', 'leo')
    const invited = await screen.findByRole('button', { name: 'Leo is invited' })
    expect(invited).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(invited)
    expect(h.api.inviteTogether).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Invite Ana' })).toBeNull() // already here
    await userEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(h.copy).toHaveBeenCalledWith('https://x/app/?juntos=code-123')
    await userEvent.click(screen.getByRole('button', { name: 'Play Title x next' }))
    expect(actions.answer).toHaveBeenCalledWith(7, true)
    await userEvent.click(screen.getByRole('button', { name: 'End the group' }))
    expect(actions.leave).toHaveBeenCalledOnce()
    expect(useTogether.getState().open).toBe(false)
  })

  it('Esc still closes it when the friend just invited comes in', async () => {
    h.api.inviteTogether.mockResolvedValue(undefined)
    useTogether.setState({ room: mine() } as never)
    render(<TogetherHost />)
    await userEvent.click(await screen.findByRole('button', { name: 'Invite Leo' }))
    act(() => useTogether.setState({ room: mine({ people: [person('me', 'Me'), person('leo', 'Leo')] }) } as never))
    expect(screen.queryByRole('button', { name: 'Leo is invited' })).toBeNull()
    await userEvent.keyboard('{Escape}')
    expect(useTogether.getState().open).toBe(false)
  })

  it('a guest sees who chooses the music and leaves', async () => {
    useTogether.setState({ room: room(), held: true } as never)
    render(<TogetherHost />)
    expect(screen.getByText(/Ana chooses the music/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Catch up' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Leave' }))
    expect(actions.leave).toHaveBeenCalledOnce()
  })

  it('the badge says with whom, and opens the group', async () => {
    useTogether.setState({ room: room({ people: [person('leo', 'Leo'), person('me', 'Me'), person('ana', 'Ana')] }) } as never)
    render(<TogetherBadge />)
    await userEvent.click(screen.getByRole('button', { name: 'Listening together: With Ana and 1 more' }))
    expect(actions.show).toHaveBeenCalledOnce()
  })

  it('a link says whose group it is before joining', async () => {
    h.api.togetherInvite.mockResolvedValue(invite)
    const onClose = vi.fn()
    render(<JoinTogetherDialog code="code-123" onClose={onClose} />)
    expect(await screen.findByRole('dialog', { name: 'With Ana' })).toBeInTheDocument()
    expect(actions.join).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Join' }))
    expect(actions.join).toHaveBeenCalledWith('code-123')
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('a link that no longer works says so', async () => {
    h.api.togetherInvite.mockRejectedValue(Object.assign(new ApiError('not_found', 'x', 404), { serverCode: 'together_ended' }))
    const onClose = vi.fn()
    render(<JoinTogetherDialog code="code-123" onClose={onClose} />)
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(toasts()).toEqual(['This group is no longer open'])
  })

  it('a guest suggests from the menu of a song instead of putting it next', async () => {
    useTogether.setState({ room: room() } as never)
    render(<TrackMenu track={track('x')} x={0} y={0} onClose={() => undefined} />)
    expect(screen.queryByText('Play next')).toBeNull()
    await userEvent.click(screen.getByText('Suggest to the group'))
    expect(actions.suggest).toHaveBeenCalledWith(track('x'))
    await waitFor(() => expect(toasts()).toEqual(['Suggested to Ana']))
  })
})
