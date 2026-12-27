import { describe, expect, it, vi } from 'vitest'
import { createNativePlayer, parseEvent, parseNow, parseSnapshot, type NocturneNativePlugin } from '@/platform/nativePlayer'

function fakePlugin() {
  let handler: (e: unknown) => void = () => undefined
  const plugin = {
    setQueue: vi.fn(async () => undefined),
    play: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    seek: vi.fn(async () => undefined),
    setVolume: vi.fn(async () => undefined),
    setRepeat: vi.fn(async () => undefined),
    setShuffle: vi.fn(async () => undefined),
    setPauseAtEnd: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    setLiked: vi.fn(async () => undefined),
    setAuth: vi.fn(async () => undefined),
    getAuth: vi.fn(async () => ({ session: { serverUrl: 'https://s', accessToken: 'a', refreshToken: 'r', expiresAt: 5, userId: 'u' } })),
    setLyricsInCar: vi.fn(async () => undefined),
    setEq: vi.fn(async () => undefined),
    setSound: vi.fn(async () => undefined),
    setAppTheme: vi.fn(async () => undefined),
    setRemoteControl: vi.fn(async () => undefined),
    connectSession: vi.fn(async (): Promise<Record<string, unknown>> => ({ id: '' })),
    connectAttach: vi.fn(async () => undefined),
    connectDetach: vi.fn(async () => undefined),
    connectVolume: vi.fn(async () => undefined),
    getSnapshot: vi.fn(async () => ({ snapshot: null })),
    resync: vi.fn(async (): Promise<{ listening?: unknown; now?: unknown }> => ({ listening: true, now: null })),
    addListener: vi.fn(async (_e: string, fn: (e: unknown) => void) => {
      handler = fn
      return { remove: async () => undefined }
    })
  }
  return { plugin: plugin as unknown as NocturneNativePlugin & typeof plugin, fire: (e: unknown) => handler(e) }
}

describe('equalizer bridge', () => {
  it('forwards the equalizer state to the plugin', async () => {
    const { plugin } = fakePlugin()
    const player = createNativePlayer(Promise.resolve({ plugin }))
    const gains = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    player.setEq({ enabled: true, preamp: -3, gains })
    await vi.waitFor(() => expect(plugin.setEq).toHaveBeenCalledWith({ enabled: true, preamp: -3, gains }))
    player.setSound({ levelling: true, automix: false })
    await vi.waitFor(() => expect(plugin.setSound).toHaveBeenCalledWith({ levelling: true, automix: false }))
  })
})

describe('app theme bridge (home-screen widgets)', () => {
  it('forwards the theme and a fixed accent', async () => {
    const { plugin } = fakePlugin()
    const player = createNativePlayer(Promise.resolve({ plugin }))
    player.setAppTheme({ theme: 'nord', accent: '#88c0d0' })
    await vi.waitFor(() => expect(plugin.setAppTheme).toHaveBeenCalledWith({ theme: 'nord', accent: '#88c0d0' }))
  })

  it('sends an empty accent when the accent follows the cover', async () => {
    const { plugin } = fakePlugin()
    const player = createNativePlayer(Promise.resolve({ plugin }))
    player.setAppTheme({ theme: 'adaptive', accent: null })
    await vi.waitFor(() => expect(plugin.setAppTheme).toHaveBeenCalledWith({ theme: 'adaptive', accent: '' }))
  })

  it('never throws when the plugin is unavailable', () => {
    const player = createNativePlayer(Promise.reject(new Error('no plugin')))
    expect(() => player.setAppTheme({ theme: 'glass', accent: null })).not.toThrow()
  })
})

describe('parseEvent', () => {
  it('accepts well formed events and rejects the rest', () => {
    expect(parseEvent({ type: 'state', status: 'playing' })).toEqual({ type: 'state', status: 'playing' })
    expect(parseEvent({ type: 'state', status: 'weird' })).toBeNull()
    expect(parseEvent({ type: 'position', position: 3, duration: -1 })).toEqual({ type: 'position', position: 3, duration: 0 })
    expect(parseEvent({ type: 'index', uid: '' })).toBeNull()
    expect(parseEvent({ type: 'command', kind: 'repeat' })).toEqual({ type: 'command', kind: 'repeat' })
    expect(parseEvent({ type: 'command', kind: 'x' })).toBeNull()
    expect(parseEvent({ type: 'liked', trackId: 't', liked: true })).toEqual({ type: 'liked', trackId: 't', liked: true })
    expect(parseEvent(null)).toBeNull()
    expect(parseEvent({ type: 'nope' })).toBeNull()
  })

  it('keeps the waiting mark of an error only when it is set', () => {
    expect(parseEvent({ type: 'error', message: 'lost' })).toStrictEqual({ type: 'error', message: 'lost' })
    expect(parseEvent({ type: 'error', message: 'lost', waiting: true })).toStrictEqual({ type: 'error', message: 'lost', waiting: true })
  })

  it('parses a snapshot defensively', () => {
    expect(parseSnapshot({ items: [] })).toBeNull()
    const snap = parseSnapshot({ items: [{ uid: 'a', trackId: 't', title: 'T', duration: 10 }, { bogus: true }], index: 9, repeat: 'one' })
    expect(snap?.items).toHaveLength(1)
    expect(snap?.index).toBe(0)
    expect(snap?.repeat).toBe('one')
  })
})

describe('createNativePlayer', () => {
  it('forwards calls in order and delivers events', async () => {
    const { plugin, fire } = fakePlugin()
    const n = createNativePlayer(Promise.resolve({ plugin }))
    const got: unknown[] = []
    n.on((e) => got.push(e))
    n.setQueue([], 0, { play: true, startAt: 5 })
    n.pause()
    n.seek(7)
    await vi.waitFor(() => expect(plugin.seek).toHaveBeenCalledWith({ position: 7 }))
    expect(plugin.setQueue).toHaveBeenCalledWith({ items: [], index: 0, play: true, startAt: 5, reset: false, context: null })
    await vi.waitFor(() => expect(plugin.addListener).toHaveBeenCalled())
    fire({ type: 'state', status: 'paused' })
    expect(got).toEqual([{ type: 'state', status: 'paused' }])
    await expect(n.auth.get()).resolves.toMatchObject({ accessToken: 'a' })
    await expect(n.getSnapshot()).resolves.toBeNull()
  })

  it('never rejects when the plugin is missing, except for the session', async () => {
    const n = createNativePlayer(Promise.reject(new Error('no plugin')))
    n.play()
    await expect(n.auth.get()).rejects.toThrow('no plugin')
    await expect(n.getSnapshot()).resolves.toBeNull()
  })
})

describe('remote control bridge (plugin)', () => {
  it('forwards setRemoteControl and parses remote events', async () => {
    const { plugin, fire } = fakePlugin()
    const player = createNativePlayer(Promise.resolve({ plugin }))
    player.setRemoteControl({ active: false })
    await vi.waitFor(() => expect(plugin.setRemoteControl).toHaveBeenCalledWith({ active: false }))
    expect(parseEvent({ type: 'remoteVolume', volume: 0.35 })).toEqual({ type: 'remoteVolume', volume: 0.35 })
    expect(parseEvent({ type: 'remoteVolume', volume: 9 })).toEqual({ type: 'remoteVolume', volume: 1 })
    expect(parseEvent({ type: 'remoteVolume', volume: 'x' })).toBeNull()
    expect(parseEvent({ type: 'remoteMuted', muted: true })).toEqual({ type: 'remoteMuted', muted: true })
    expect(parseEvent({ type: 'remoteTransport', action: 'seek', position: 12 })).toEqual({ type: 'remoteTransport', action: 'seek', position: 12 })
    expect(parseEvent({ type: 'remoteTransport', action: 'explode' })).toBeNull()
    void fire
  })
})

describe('native session bridge', () => {
  const tokens = { serverUrl: 'https://s', accessToken: 'a', refreshToken: 'r', expiresAt: 5, userId: 'u', profile: '{"name":"Ana"}' }
  const setup = (refreshAuth?: () => Promise<unknown>) => {
    const fake = fakePlugin()
    Object.assign(fake.plugin, refreshAuth ? { refreshAuth: vi.fn(refreshAuth) } : {})
    return { ...fake, auth: createNativePlayer(Promise.resolve({ plugin: fake.plugin })).auth }
  }

  it('reads and writes the tokens, profile included', async () => {
    const { plugin, auth } = setup()
    plugin.getAuth.mockResolvedValueOnce({ session: tokens })
    await expect(auth.get()).resolves.toEqual(tokens)
    await auth.set(tokens)
    expect(plugin.setAuth).toHaveBeenLastCalledWith({ session: tokens })
    await auth.set(null)
    expect(plugin.setAuth).toHaveBeenLastCalledWith({ session: null })
  })

  it('gives null for a malformed session and rejects when it cannot be read', async () => {
    const { plugin, auth } = setup()
    plugin.getAuth.mockResolvedValueOnce({ session: { serverUrl: 'https://s' } as never })
    await expect(auth.get()).resolves.toBeNull()
    plugin.getAuth.mockRejectedValueOnce(new Error('boom'))
    await expect(auth.get()).rejects.toThrow('boom')
  })

  it('returns the refreshed tokens or why the session ended', async () => {
    await expect(setup(async () => ({ session: tokens })).auth.refresh()).resolves.toEqual({ tokens })
    await expect(setup(async () => ({ ended: 'session_revoked' })).auth.refresh()).resolves.toEqual({ ended: 'session_revoked' })
  })

  it.each([
    ['the server is unreachable', () => Promise.reject(new Error('NETWORK'))],
    ['the answer is malformed', async () => ({ session: { accessToken: 'a' } })],
    ['the native module is old', undefined]
  ])('rejects refresh as a network error when %s', async (_case, refreshAuth) => {
    await expect(setup(refreshAuth).auth.refresh()).rejects.toMatchObject({ name: 'ApiError', code: 'network' })
  })

  it('announces new tokens and the end of the session until unsubscribed', async () => {
    const { plugin, auth, fire } = setup()
    const listener = vi.fn()
    const off = auth.on(listener)
    await vi.waitFor(() => expect(plugin.addListener).toHaveBeenCalled())
    fire({ type: 'auth', session: tokens })
    fire({ type: 'auth', session: {} })
    fire({ type: 'authEnded', reason: 'account_disabled' })
    fire({ type: 'state', status: 'playing' })
    expect(listener.mock.calls).toEqual([[{ type: 'tokens', tokens }], [{ type: 'ended', reason: 'account_disabled' }]])
    off()
    fire({ type: 'authEnded', reason: 'x' })
    expect(listener).toHaveBeenCalledTimes(2)
  })
})

describe('resync', () => {
  it('subscribes again only when native has lost the subscription, and once', async () => {
    const { plugin, fire } = fakePlugin()
    const player = createNativePlayer(Promise.resolve({ plugin }))
    const heard = vi.fn()
    player.on(heard)
    await vi.waitFor(() => expect(plugin.addListener).toHaveBeenCalledTimes(1))
    const now = { uid: 'u1', count: 3, status: 'playing', position: 4, duration: 204 }
    plugin.resync.mockResolvedValue({ listening: true, now })
    expect(await player.resync()).toEqual(now)
    expect(plugin.addListener).toHaveBeenCalledTimes(1)
    plugin.resync.mockResolvedValue({ listening: false, now })
    await Promise.all([player.resync(), player.resync()])
    expect(plugin.addListener).toHaveBeenCalledTimes(2)
    fire({ type: 'index', uid: 'u2' })
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it('is quiet when native cannot answer or says nonsense', async () => {
    const { plugin } = fakePlugin()
    const player = createNativePlayer(Promise.resolve({ plugin }))
    plugin.resync.mockRejectedValueOnce(new Error('not implemented'))
    expect(await player.resync()).toBeNull()
    plugin.resync.mockResolvedValueOnce({ listening: true, now: { uid: 'u', status: 'dancing' } })
    expect(await player.resync()).toBeNull()
  })
})

describe('Nocturne Connect bridge', () => {
  it('reads the session kept natively and hands its events over', async () => {
    const { plugin, fire } = fakePlugin()
    const player = createNativePlayer(Promise.resolve({ plugin }))
    expect(await player.connect!.session()).toEqual({ id: '' })
    plugin.connectSession.mockResolvedValue({ id: 'cs_1', volume: 0.4, muted: false })
    expect(await player.connect!.session()).toEqual({ id: 'cs_1', volume: 0.4, muted: false })
    const seen: unknown[] = []
    player.on((e) => seen.push(e))
    await vi.waitFor(() => expect(plugin.addListener).toHaveBeenCalled())
    fire({ type: 'connect', event: { type: 'closed' } })
    expect(seen).toEqual([{ type: 'connect', event: { type: 'closed' } }])
  })

  it('keeps the parts of the queue in a snapshot', () => {
    const item = { uid: 'u', trackId: 't', title: '', artist: '', album: '', artworkUrl: '', duration: 1 }
    const snap = parseSnapshot({ items: [{ ...item, queued: true }, { ...item, uid: 'v', place: 2 }], index: 0, context: { type: 'album', id: 'a' } })!
    expect(snap.items.map((i) => [i.queued, i.place])).toEqual([[true, undefined], [undefined, 2]])
    expect(snap.context).toEqual({ type: 'album', id: 'a' })
    expect(parseNow({ uid: 'u', status: 'playing', changed: true })?.changed).toBe(true)
  })
})
