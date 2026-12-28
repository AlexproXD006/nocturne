import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Chat, ChatMessage, ChatPage as Page, FriendsOverview } from '@/api/types'
import { ApiError } from '@/api/errors'
import { usePush, useSession } from '@/services'
import { waitingCount } from '@/hooks/useFriends'
import { chatKey, send } from '@/hooks/useChat'
import { resources } from '@/lib/resource'
import { chatOnScreen, openChat, useOutbox } from '@/store/chat'
import { useNav } from '@/store/nav'
import { usePlaylistUi } from '@/store/playlists'
import { useSendSong } from '@/store/sendSong'
import { useUi } from '@/store/ui'
import { ChatPage } from '@/pages/Chat'
import { FriendsPage } from '@/pages/Friends'
import { PrivacyPage } from '@/pages/Privacy'
import { ProfilePage } from '@/pages/Profile'
import { SendSongHost } from '@/components/FriendDialogs'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: {
    friends: vi.fn(),
    chats: vi.fn(),
    chatMessages: vi.fn(),
    sendMessage: vi.fn(),
    markChatRead: vi.fn(),
    deleteMessage: vi.fn(),
    search: vi.fn(),
    receivedSongs: vi.fn(),
    markSongsRead: vi.fn(),
    friendsActivity: vi.fn(),
    socialSettings: vi.fn(),
    sendSong: vi.fn(),
    profile: vi.fn()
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

const ana = { id: 'f1', name: 'Ana', avatar: [] }
const gone = { id: 'f1', name: '', avatar: [], gone: true as const }
let clock = 0
const message = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({ id, mine: false, text: id, at: new Date(Date.UTC(2026, 4, 4, 12, 0, clock++)).toISOString(), ...over })
const page = (items: ChatMessage[], over: Partial<Page> = {}): Page => ({ person: ana, items, more: false, ...over })
const overview = (over: Partial<FriendsOverview> = {}): FriendsOverview => ({ friends: [], received: [], sent: [], blocked: [], unreadSongs: 0, ...over })
const capable = (chat: boolean): void => useSession.setState({ server: { name: 'x', version: '2', apiVersion: 1, capabilities: { social: true, playlists: true, ...(chat && { chat }) } } } as never)

/** A promise answered by hand. */
function later<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((yes, no) => ((resolve = yes), (reject = no)))
  return { promise, resolve, reject }
}
const visible = (state: 'visible' | 'hidden'): void => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}
const event = (): void => act(() => resources.invalidate('friends:'))
const box = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: 'Write a message' })
const shown = (): string[] => [...document.querySelectorAll('.chat-bubble')].map((b) => b.textContent!)

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  h.playTracks.mockClear()
  clock = 0
  resources.clear()
  useOutbox.getState().reset()
  useNav.getState().reset()
  useSendSong.getState().close()
  usePlaylistUi.getState().closePicker()
  useUi.setState({ toasts: [], fullscreen: false, videoFull: false } as never)
  visible('visible')
  capable(true)
  h.api.friends.mockResolvedValue(overview())
  h.api.chats.mockResolvedValue([])
  h.api.chatMessages.mockResolvedValue(page([message('hola')]))
  h.api.markChatRead.mockResolvedValue(undefined)
  h.api.deleteMessage.mockResolvedValue(undefined)
  h.api.friendsActivity.mockResolvedValue([])
  h.api.receivedSongs.mockResolvedValue([])
  h.api.socialSettings.mockResolvedValue({ bio: '', showProfile: false, showNow: false, showTop: false, showActivity: false, privateUntil: null })
})

describe('sending', () => {
  it('shows it at once, on its way, and then as the server has it', async () => {
    const answer = later<ChatMessage>()
    h.api.sendMessage.mockReturnValue(answer.promise)
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    await userEvent.type(box(), 'qué tal{Enter}')
    expect(h.api.sendMessage).toHaveBeenCalledWith('f1', { text: 'qué tal' })
    expect(box()).toHaveValue('')
    expect(shown()).toEqual(['hola', 'qué tal'])
    expect(screen.getByText('Sending…')).toBeInTheDocument()
    const sent = message('m2', { mine: true, text: 'qué tal', read: false })
    h.api.chatMessages.mockResolvedValue(page([message('hola'), sent]))
    await act(async () => answer.resolve(sent))
    expect(shown()).toEqual(['hola', 'qué tal'])
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument()
  })

  it('gives back what could not be sent, before what is being written, and says why', async () => {
    const answer = later<ChatMessage>()
    h.api.sendMessage.mockReturnValue(answer.promise)
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    await userEvent.type(box(), 'uno{Enter}')
    await userEvent.type(box(), 'dos{Enter}')
    await userEvent.type(box(), 'tres')
    await act(async () => answer.reject(new ApiError('rate_limited', 'Too many messages.', 429)))
    expect(box()).toHaveValue('uno\ndos\ntres')
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1)
    expect(shown()).toEqual(['hola'])
    expect(useUi.getState().toasts[0]).toMatchObject({ message: 'Not sent. Too many messages.', tone: 'error' })
  })

  it('gives it back even when the page was left meanwhile', async () => {
    const answer = later<ChatMessage>()
    h.api.sendMessage.mockReturnValue(answer.promise)
    const view = render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    await userEvent.type(box(), 'espera{Enter}')
    view.unmount()
    await act(async () => answer.reject(new ApiError('network', 'No connection')))
    render(<ChatPage id="f1" />)
    expect(await screen.findByRole('textbox')).toHaveValue('espera')
  })

  it('sends them one after another, in order', async () => {
    const first = later<ChatMessage>()
    h.api.sendMessage.mockReturnValueOnce(first.promise).mockResolvedValue(message('m3', { mine: true }))
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    await userEvent.type(box(), 'uno{Enter}')
    await userEvent.type(box(), 'dos{Enter}')
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1)
    await act(async () => first.resolve(message('m2', { mine: true })))
    expect(h.api.sendMessage.mock.calls.map((c) => c[1])).toEqual([{ text: 'uno' }, { text: 'dos' }])
  })

  it('leaves nothing of the account before', async () => {
    const answer = later<ChatMessage>()
    h.api.sendMessage.mockReturnValue(answer.promise)
    send('f1', 'uno')
    await act(async () => undefined)
    useOutbox.getState().reset()
    await act(async () => answer.reject(new ApiError('network', 'No connection')))
    expect(useOutbox.getState()).toMatchObject({ drafts: {}, sending: {} })
    h.api.sendMessage.mockReturnValue(new Promise(() => undefined))
    send('f1', 'dos')
    await act(async () => undefined)
    useOutbox.getState().reset()
    send('f1', 'tres')
    await act(async () => undefined)
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('f1', { text: 'tres' })
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('does not send while a word is being chosen, nor nothing, nor too much', async () => {
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await userEvent.type(box(), 'に')
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })
    await act(async () => undefined)
    expect(box()).toHaveValue('に')
    expect(h.api.sendMessage).not.toHaveBeenCalled()
    fireEvent.change(box(), { target: { value: 'x'.repeat(2001) } })
    expect(screen.getByText('2,001 of 2,000 characters')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await act(async () => undefined)
    expect(h.api.sendMessage).not.toHaveBeenCalled()
  })

  it('writes another line with Enter on a touch screen', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('coarse'), addEventListener: () => undefined, removeEventListener: () => undefined }))
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    expect(box()).not.toHaveFocus()
    await userEvent.type(box(), 'uno{Enter}dos')
    expect(box()).toHaveValue('uno\ndos')
    expect(h.api.sendMessage).not.toHaveBeenCalled()
    // Pressing the button does not take the focus from the box: the keyboard would go away.
    const press = createEvent.mouseDown(screen.getByRole('button', { name: 'Send' }))
    fireEvent(screen.getByRole('button', { name: 'Send' }), press)
    expect(press.defaultPrevented).toBe(true)
    vi.unstubAllGlobals()
  })

  it('sends a song, not one that nobody else can hear', async () => {
    h.api.search.mockResolvedValue({ tracks: [track('s1'), track('s2', { upload: 'private' }), track('yt:abc')], albums: [], artists: [], playlists: [] })
    h.api.sendMessage.mockReturnValue(new Promise(() => undefined))
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    await userEvent.type(box(), 'a medias')
    await userEvent.click(screen.getByRole('button', { name: 'Send a song' }))
    const dialog = screen.getByRole('dialog', { name: 'Send a song' })
    await userEvent.type(within(dialog).getByRole('searchbox'), 'tide')
    const found = await within(dialog).findAllByRole('listitem')
    expect(h.api.search).toHaveBeenCalledWith('tide', expect.objectContaining({ types: ['track'] }))
    expect(found).toHaveLength(1)
    await userEvent.click(within(found[0]!).getByRole('button'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledWith('f1', { trackId: 's1' }))
    expect(box()).toHaveValue('a medias')
  })

  it('says which song could not be sent', async () => {
    h.api.sendMessage.mockRejectedValue(new ApiError('network', 'No connection'))
    send('f1', '', track('s1'))
    await waitFor(() => expect(useUi.getState().toasts[0]?.message).toBe(`${track('s1').title} was not sent. No connection`))
  })
})

describe('receiving', () => {
  it('asks again when told of a new one while it was still loading', async () => {
    const first = later<Page>()
    const [one, two] = [message('uno'), message('dos')]
    h.api.chatMessages.mockReturnValueOnce(first.promise).mockResolvedValue(page([one, two]))
    render(<ChatPage id="f1" />)
    await waitFor(() => expect(h.api.chatMessages).toHaveBeenCalledTimes(1))
    event()
    await act(async () => first.resolve(page([one])))
    await waitFor(() => expect(shown()).toEqual(['uno', 'dos']))
  })

  it('puts the latest together with those before: none twice, none missing, none deleted', async () => {
    const all = Array.from({ length: 8 }, (_, i) => message(`m${i}`))
    h.api.chatMessages.mockResolvedValueOnce(page(all.slice(2, 5), { more: true }))
    render(<ChatPage id="f1" />)
    await screen.findByText('m4')
    h.api.chatMessages.mockResolvedValueOnce(page(all.slice(0, 2)))
    await userEvent.click(screen.getByRole('button', { name: 'Earlier messages' }))
    await waitFor(() => expect(shown()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']))
    expect(h.api.chatMessages).toHaveBeenLastCalledWith('f1', { before: 'm2', limit: 50 })
    expect(screen.queryByRole('button', { name: 'Earlier messages' })).not.toBeInTheDocument()

    // Three more have arrived, m1 and m3 are gone, and only two come in each answer.
    const now = all.filter((m) => m.id !== 'm1' && m.id !== 'm3')
    h.api.chatMessages.mockImplementation(async (_: string, { before }: { before?: string }) => {
      const end = before ? now.findIndex((m) => m.id === before) : now.length
      return page(now.slice(Math.max(0, end - 2), end), { more: end > 2 })
    })
    event()
    await waitFor(() => expect(shown()).toEqual(['m0', 'm2', 'm4', 'm5', 'm6', 'm7']))
  })

  it('keeps the earlier ones that arrive while the latest are asked for', async () => {
    const all = Array.from({ length: 4 }, (_, i) => message(`m${i}`))
    h.api.chatMessages.mockResolvedValueOnce(page(all.slice(2, 3), { more: true }))
    render(<ChatPage id="f1" />)
    await screen.findByText('m2')
    const [older, latest] = [later<Page>(), later<Page>()]
    h.api.chatMessages.mockImplementation((_: string, { before }: { before?: string }) => (before ? older : latest).promise)
    await userEvent.click(screen.getByRole('button', { name: 'Earlier messages' }))
    event()
    await act(async () => older.resolve(page(all.slice(0, 2))))
    await act(async () => latest.resolve(page(all.slice(2, 4), { more: true })))
    expect(shown()).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(resources.peek<Page>(chatKey('f1'))?.more).toBe(false)
  })

  it('can ask for the earlier ones again when it failed', async () => {
    h.api.chatMessages.mockResolvedValueOnce(page([message('m2')], { more: true })).mockRejectedValueOnce(new ApiError('network', 'x'))
    render(<ChatPage id="f1" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Earlier messages' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Earlier messages' })).toBeEnabled())
    h.api.chatMessages.mockResolvedValueOnce(page([{ ...message('m1'), at: '2026-05-01T00:00:00Z' }]))
    await userEvent.click(screen.getByRole('button', { name: 'Earlier messages' }))
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']))
  })

  it('follows what arrives at the end, and only says it when reading above', async () => {
    let height = 1000
    const size = { clientHeight: 400, scrollHeight: 0 }
    const spies = (['clientHeight', 'scrollHeight'] as const).map((k) => vi.spyOn(HTMLElement.prototype, k, 'get').mockImplementation(() => (k === 'scrollHeight' ? height : size[k])))
    const items = [message('uno')]
    h.api.chatMessages.mockImplementation(async () => page([...items]))
    render(<ChatPage id="f1" />)
    await screen.findByText('uno')
    const log = screen.getByRole('region')
    expect(log.scrollTop).toBe(1000)
    height = 1100
    items.push(message('dos'))
    event()
    await screen.findByText('dos')
    expect(log.scrollTop).toBe(1100)
    expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument()

    log.scrollTop = 200
    fireEvent.scroll(log)
    height = 1200
    items.push(message('tres'))
    event()
    const fresh = await screen.findByRole('button', { name: 'New messages' })
    expect(log.scrollTop).toBe(200)
    await userEvent.click(fresh)
    expect(log.scrollTop).toBe(1200)
    expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument()
    spies.forEach((s) => s.mockRestore())
  })

  it('goes back to friends when there is no such conversation', async () => {
    useNav.getState().go({ name: 'chat', id: 'f1' })
    h.api.chatMessages.mockRejectedValue(new ApiError('not_found', 'x', 404))
    render(<ChatPage id="f1" />)
    await waitFor(() => expect(useNav.getState().route).toEqual({ name: 'friends' }))
    expect(useUi.getState().toasts.map((t) => t.message)).toEqual(['This conversation is not there any more'])
  })

  it('says what went wrong and tries again', async () => {
    h.api.chatMessages.mockRejectedValueOnce(new ApiError('network', 'No connection'))
    render(<ChatPage id="f1" />)
    expect(await screen.findByText('No connection')).toBeInTheDocument()
    expect(useNav.getState().route.name).toBe('home')
    await userEvent.click(screen.getByRole('button', { name: /again/i }))
    expect(await screen.findByText('hola')).toBeInTheDocument()
  })
})

describe('messages', () => {
  it('says whose each one is, keeps its lines and never reads it as HTML', async () => {
    h.api.chatMessages.mockResolvedValue(page([message('a', { text: 'una\n<b>dos</b>' }), message('b', { mine: true, text: 'tres', read: false })]))
    render(<ChatPage id="f1" />)
    const log = await screen.findByRole('log', { name: 'Conversation with Ana' })
    const [theirs, mine] = [...log.querySelectorAll('[data-id]')]
    expect(theirs).toHaveTextContent('Ana: una <b>dos</b>')
    expect(theirs!.querySelector('.chat-bubble')!.textContent).toBe('una\n<b>dos</b>')
    expect(mine).toHaveTextContent('You: tres')
    expect(within(log).getByRole('heading')).toHaveTextContent(/May 4/)
  })

  it('has the time once for each group', async () => {
    const at = (minute: number): string => new Date(2026, 4, 4, 12, minute).toISOString()
    h.api.chatMessages.mockResolvedValue(page([message('a', { at: at(0) }), message('b', { at: at(1) }), message('c', { at: at(2), mine: true }), message('d', { at: at(30), mine: true })]))
    render(<ChatPage id="f1" />)
    await screen.findByText('d')
    expect([...document.querySelectorAll('time')].map((t) => t.dateTime)).toEqual([at(1), at(2), at(30)])
  })

  it('says “read” once, under the last one that was', async () => {
    h.api.chatMessages.mockResolvedValue(page([message('a', { mine: true, read: true }), message('b', { mine: true, read: true }), message('c', { mine: true, read: false }), message('d')]))
    render(<ChatPage id="f1" />)
    const read = await screen.findByText('Read')
    expect(read.closest('[data-id]')).toHaveAttribute('data-id', 'b')
  })

  it.each([
    [{}, []],
    [{ heard: true }, ['Heard']],
    [{ kept: true }, ['Added to a playlist']],
    [{ forwarded: true }, ['Sent on']],
    [{ heard: true, kept: true, forwarded: true }, ['Heard', 'Added to a playlist', 'Sent on']]
  ])('says what became of a song of mine, and nothing of what did not happen: %o', async (news, said) => {
    h.api.chatMessages.mockResolvedValue(page([message('a', { mine: true, text: '', track: track('s1'), read: false, heard: false, kept: false, forwarded: false, ...news })]))
    render(<ChatPage id="f1" />)
    await screen.findByText(track('s1').title)
    expect([...document.querySelectorAll('.chat-news li')].map((li) => li.textContent!.trim())).toEqual(said)
    expect(screen.queryByRole('button', { name: /playlist|Send .* on/ })).not.toBeInTheDocument()
  })

  it('plays, keeps and sends on a song from its card', async () => {
    h.api.chatMessages.mockResolvedValue(page([message('a', { text: 'escucha', track: track('s1') })]))
    render(<ChatPage id="f1" />)
    const { title } = track('s1')
    await userEvent.click(await screen.findByRole('button', { name: `Play ${title}` }))
    expect(h.playTracks).toHaveBeenCalledWith([track('s1')], 0, expect.anything())
    await userEvent.click(screen.getByRole('button', { name: `Add ${title} to a playlist` }))
    expect(usePlaylistUi.getState().picker?.tracks).toEqual([track('s1')])
    await userEvent.click(screen.getByRole('button', { name: `Send ${title} on` }))
    expect(useSendSong.getState().track).toEqual(track('s1'))
  })

  it('says that a song is not there any more', async () => {
    h.api.chatMessages.mockResolvedValue(page([message('a', { text: '', track: null })]))
    render(<ChatPage id="f1" />)
    expect(await screen.findByText('This song is not there any more')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Play/ })).not.toBeInTheDocument()
  })

  it('deletes one of mine, after asking', async () => {
    const [a, b] = [message('a'), message('b', { mine: true })]
    h.api.chatMessages.mockResolvedValue(page([a, b]))
    render(<ChatPage id="f1" />)
    const [only, ...others] = await screen.findAllByRole('button', { name: 'Delete message' })
    expect(others).toHaveLength(0)
    only!.focus()
    await userEvent.keyboard('{Enter}')
    const dialog = screen.getByRole('dialog', { name: 'Delete this message?' })
    expect(dialog).toHaveTextContent('It is deleted for both of you.')
    h.api.chatMessages.mockResolvedValue(page([a]))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(h.api.deleteMessage).toHaveBeenCalledWith('b')
    await waitFor(() => expect(shown()).toEqual(['a']))
  })
})

describe('read', () => {
  it('only when it can be seen', async () => {
    visible('hidden')
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    expect(h.api.markChatRead).not.toHaveBeenCalled()
    act(() => useUi.setState({ fullscreen: true }))
    act(() => visible('visible'))
    await act(async () => undefined)
    expect(h.api.markChatRead).not.toHaveBeenCalled()
    act(() => useUi.setState({ fullscreen: false }))
    await waitFor(() => expect(h.api.markChatRead).toHaveBeenCalledTimes(1))
    event()
    await waitFor(() => expect(h.api.chatMessages.mock.calls.length).toBeGreaterThan(1))
    expect(h.api.markChatRead).toHaveBeenCalledTimes(1)
  })

  it('tries again with the next answer when it failed, and says each new one', async () => {
    h.api.markChatRead.mockRejectedValueOnce(new ApiError('network', 'x'))
    const items = [message('uno')]
    h.api.chatMessages.mockImplementation(async () => page([...items]))
    render(<ChatPage id="f1" />)
    await waitFor(() => expect(h.api.markChatRead).toHaveBeenCalledTimes(1))
    event()
    await waitFor(() => expect(h.api.markChatRead).toHaveBeenCalledTimes(2))
    items.push(message('dos'))
    event()
    await waitFor(() => expect(h.api.markChatRead).toHaveBeenCalledTimes(3))
  })
})

describe('somebody who is not a friend any more', () => {
  it('is nobody: it can be read, and not written to', async () => {
    h.api.chatMessages.mockResolvedValue(page([message('hola'), message('b', { mine: true })]))
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    expect(box()).toBeInTheDocument()
    h.api.markChatRead.mockClear()
    h.api.chatMessages.mockResolvedValue(page([message('hola'), message('b', { mine: true }), message('c')], { person: gone }))
    event()
    expect(await screen.findByRole('heading', { name: 'User not found' })).toBeInTheDocument()
    expect(screen.queryByText(/Ana/)).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /profile/ })).not.toBeInTheDocument()
    expect(screen.getByText('You can\'t write to them.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete message' })).toBeInTheDocument()
    expect(h.api.markChatRead).not.toHaveBeenCalled()
  })

  it('is nobody in the list too', async () => {
    h.api.chats.mockResolvedValue([{ person: gone, last: message('hola'), unread: 0 }] satisfies Chat[])
    render(<FriendsPage />)
    await userEvent.click(await screen.findByRole('button', { name: /User not found/ }))
    expect(useNav.getState().route).toEqual({ name: 'chat', id: 'f1' })
  })
})

describe('on the other pages', () => {
  const chats: Chat[] = [
    { person: ana, last: { id: 'a', mine: false, text: 'hola', at: new Date().toISOString() }, unread: 3 },
    { person: { id: 'f2', name: 'Leo', avatar: [] }, last: { id: 'b', mine: true, text: '', at: new Date().toISOString(), track: track('s9') }, unread: 0 }
  ]

  it('friends: the conversations instead of the songs received, which are not marked as read', async () => {
    h.api.friends.mockResolvedValue(overview({ friends: [ana, { id: 'f2', name: 'Leo', avatar: [], now: track('s1') }], unreadSongs: 2, unreadMessages: 3 }))
    h.api.chats.mockResolvedValue(chats)
    render(<FriendsPage />)
    expect(await screen.findByRole('button', { name: /^Ana.*hola.*3 unread/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: new RegExp(`^Leo.*You:.*${track('s9').title}`) })).toBeInTheDocument()
    expect(h.api.receivedSongs).not.toHaveBeenCalled()
    expect(h.api.markSongsRead).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Write to Leo' }))
    expect(useNav.getState().route).toEqual({ name: 'chat', id: 'f2' })
    await userEvent.click(screen.getByRole('button', { name: 'Write to Ana' }))
    expect(useNav.getState().route).toEqual({ name: 'chat', id: 'f1' })
  })

  it('a profile has the way to write, and privacy says what is seen of a song', async () => {
    h.api.profile.mockResolvedValue({ ...ana, bio: '', playlists: [] })
    render(<ProfilePage id="f1" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Write' }))
    expect(useNav.getState().route).toEqual({ name: 'chat', id: 'f1' })
    render(<PrivacyPage />)
    expect(await screen.findByText(/Whoever sends you a song sees/)).toBeInTheDocument()
  })

  it('a song sent from its menu goes to the chat', async () => {
    h.api.friends.mockResolvedValue(overview({ friends: [ana] }))
    h.api.sendMessage.mockResolvedValue(message('x', { mine: true }))
    useSendSong.getState().open(track('s1'))
    render(<SendSongHost />)
    await userEvent.type(await screen.findByRole('textbox'), 'mira')
    await userEvent.click(await screen.findByRole('button', { name: 'Send to Ana' }))
    expect(h.api.sendMessage).toHaveBeenCalledWith('f1', { text: 'mira', trackId: 's1' })
    expect(h.api.sendSong).not.toHaveBeenCalled()
  })

  it('counts everything unread once', () => {
    const received = [{ ...ana, at: '' }]
    expect(waitingCount(overview({ received, unreadSongs: 2, unreadMessages: 5 }))).toBe(6)
    expect(waitingCount(overview({ received, unreadSongs: 2 }))).toBe(3)
    expect(waitingCount(undefined)).toBe(0)
  })

  it('knows whether a conversation is being looked at, and opens it from the full screen player', () => {
    useUi.getState().setFullscreen(true)
    openChat('f1')
    expect(useNav.getState().route).toEqual({ name: 'chat', id: 'f1' })
    expect(useUi.getState().fullscreen).toBe(false)
    expect(chatOnScreen('f1')).toBe(true)
    expect(chatOnScreen('f2')).toBe(false)
    useUi.getState().setFullscreen(true)
    expect(chatOnScreen('f1')).toBe(false)
    useUi.getState().setFullscreen(false)
    visible('hidden')
    expect(chatOnScreen('f1')).toBe(false)
  })
})

describe('the offer of notifications', () => {
  const turnOn = vi.fn(async () => undefined)
  const notNow = vi.fn(() => usePush.setState({ offer: false }))
  const question = 'Want to know when someone writes to you?'
  beforeEach(() => {
    turnOn.mockClear()
    notNow.mockClear()
    usePush.setState({ offer: true, busy: false, error: null, turnOn, notNow })
  })

  it('is above the box and turns them on', async () => {
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    expect(screen.getByText(question)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Turn on', description: question }))
    expect(turnOn).toHaveBeenCalledTimes(1)
    // It does not take the keyboard from the box.
    expect(box()).toHaveFocus()
    act(() => usePush.setState({ busy: true }))
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Not now' })).toBeDisabled()
    act(() => usePush.setState({ busy: false, error: 'It did not work.' }))
    expect(screen.getByRole('alert')).toHaveTextContent('It did not work.')
  })

  it('goes away with "Not now"', async () => {
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(notNow).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(question)).not.toBeInTheDocument()
    expect(box()).toBeInTheDocument()
  })

  it('is not made when there is nothing to offer', async () => {
    usePush.setState({ offer: false })
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    expect(screen.queryByText(question)).not.toBeInTheDocument()
  })

  it('is not made when there is nobody to write to', async () => {
    h.api.chatMessages.mockResolvedValue(page([message('hola')], { person: gone }))
    render(<ChatPage id="f1" />)
    await screen.findByText('hola')
    expect(screen.queryByText(question)).not.toBeInTheDocument()
  })
})

describe('a server without chat', () => {
  it('has everything as before', async () => {
    capable(false)
    h.api.friends.mockResolvedValue(overview({ friends: [ana], unreadSongs: 1 }))
    h.api.receivedSongs.mockResolvedValue([{ id: 'm1', person: ana, track: track('s9'), note: 'For you', at: new Date().toISOString() }])
    h.api.markSongsRead.mockResolvedValue(undefined)
    h.api.profile.mockResolvedValue({ ...ana, bio: '', playlists: [] })
    const view = render(<FriendsPage />)
    expect(await screen.findByText(': For you')).toBeInTheDocument()
    await waitFor(() => expect(h.api.markSongsRead).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: /^Write/ })).not.toBeInTheDocument()
    view.unmount()
    render(<ProfilePage id="f1" />)
    await screen.findByRole('heading', { name: 'Ana' })
    expect(screen.queryByRole('button', { name: 'Write' })).not.toBeInTheDocument()
    render(<PrivacyPage />)
    await screen.findAllByRole('switch')
    expect(screen.queryByText(/Whoever sends you a song sees/)).not.toBeInTheDocument()
    h.api.sendSong.mockResolvedValue({ id: 'x' })
    useSendSong.getState().open(track('s1'))
    render(<SendSongHost />)
    await userEvent.click(await screen.findByRole('button', { name: 'Send to Ana' }))
    expect(h.api.sendSong).toHaveBeenCalledWith('f1', 's1', '')
    expect(h.api.chats).not.toHaveBeenCalled()
    expect(h.api.sendMessage).not.toHaveBeenCalled()
  })
})
