import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConnectStore, type ConnectApi } from '@/store/connect'
import { createQueue, emptyQueue, type QueueState } from '@/player/queue'
import type { ConnectSession } from '@/api/types'
import { track } from '../helpers/fixtures'

class FakeEventSource {
  static instances: FakeEventSource[] = []
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  readyState = 1
  constructor(public url: string) { FakeEventSource.instances.push(this) }
  close(): void { this.readyState = 2 }
  emit(data: unknown): void { this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent) }
}

let lastPlay: unknown[] = []
function fakePlayer(initial?: Partial<QueueState>) {
  const calls: string[] = []
  const subs = new Set<(...a: never[]) => void>()
  const state = {
    status: 'playing' as const,
    position: 12,
    duration: 100,
    volume: 0.8,
    muted: false,
    queue: { ...createQueue([track('t1')], 0), ...initial } as QueueState,
    play: () => calls.push('play'),
    pause: () => calls.push('pause'),
    toggle: () => calls.push('toggle'),
    next: async () => { calls.push('next') },
    previous: async () => { calls.push('previous') },
    seek: (s: number) => calls.push(`seek:${s}`),
    setShuffle: (on: boolean) => calls.push(`shuffle:${on}`),
    setRepeat: (m: string) => calls.push(`repeat:${m}`),
    setVolume: (v: number) => calls.push(`volume:${v}`),
    stop: () => calls.push('stop'),
    playTracks: async (...a: unknown[]) => { calls.push('playTracks'); lastPlay = a },
    addToQueue: (t: { id: string }[]) => calls.push(`addToQueue:${t.map((x) => x.id).join(',')}`),
    addNext: (t: { id: string }[]) => calls.push(`addNext:${t.map((x) => x.id).join(',')}`)
  }
  return {
    calls,
    getState: () => state as never,
    subscribe: (fn: (...a: never[]) => void) => { subs.add(fn); return () => { subs.delete(fn) } },
    fire: () => subs.forEach((f) => f())
  }
}

const volumes: number[] = []
function fakeApi(sessions: ConnectSession[] = []) {
  const log: string[] = []
  const api: ConnectApi & { log: string[]; sessions: ConnectSession[] } = {
    log,
    sessions,
    async connectRegister(name, platform, controllable) {
      log.push('register')
      return { id: 'cs_self', name, platform, controllable, state: {}, online: false, lastSeenAt: '' }
    },
    async connectSessions() { log.push('sessions'); return { sessions: api.sessions } },
    async connectUnregister(id) { log.push(`unregister:${id}`) },
    async connectPutState() { log.push('putState') },
    async connectHeartbeat() { log.push('heartbeat') },
    async connectCommand(id, kind, payload) { log.push(`command:${id}:${kind}`); if (kind === 'setVolume') volumes.push((payload as { volume?: number }).volume ?? NaN) },
    async connectEventsUrl() { return 'https://x/events?access_token=t' }
  }
  return api
}

function session(over: Partial<ConnectSession> = {}): ConnectSession {
  return {
    id: 'cs_pc', name: 'PC Chrome', platform: 'web', controllable: true,
    state: { status: 'playing', track: track('remote'), position: 30 },
    online: true, lastSeenAt: '2026-11-10T00:00:00Z', ...over
  }
}

beforeEach(() => { FakeEventSource.instances = [] })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('connect store', () => {
  it('registers a session and opens an SSE stream on start', async () => {
    const api = fakeApi()
    const player = fakePlayer()
    const store = createConnectStore({
      api, player, deviceName: 'My PC', platform: 'web',
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    await store.getState().start()
    expect(api.log).toContain('register')
    expect(store.getState().selfId).toBe('cs_self')
    expect(FakeEventSource.instances).toHaveLength(1)
    await store.getState().stop()
    expect(api.log).toContain('unregister:cs_self')
  })

  it('executes an incoming command on the local player', async () => {
    const api = fakeApi()
    const player = fakePlayer()
    const store = createConnectStore({
      api, player, deviceName: 'My PC', platform: 'web',
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    await store.getState().start()
    const es = FakeEventSource.instances[0]!
    es.emit({ type: 'command', kind: 'pause', payload: {} })
    es.emit({ type: 'command', kind: 'setShuffle', payload: { on: true } })
    es.emit({ type: 'command', kind: 'seek', payload: { position: 55 } })
    expect(player.calls).toContain('pause')
    expect(player.calls).toContain('shuffle:true')
    expect(player.calls).toContain('seek:55')
    await store.getState().stop()
  })

  it('refresh() lists other sessions, excluding our own', async () => {
    const api = fakeApi([session({ id: 'cs_self' }), session({ id: 'cs_pc' })])
    const store = createConnectStore({
      api, player: fakePlayer(), deviceName: 'X', platform: 'web',
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    await store.getState().start()
    await store.getState().refresh()
    const ids = store.getState().sessions.map((s) => s.id)
    expect(ids).toEqual(['cs_pc'])
    await store.getState().stop()
  })

  it('command() forwards to the API', async () => {
    const api = fakeApi()
    const store = createConnectStore({
      api, player: fakePlayer(), deviceName: 'X', platform: 'web',
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    await store.getState().command('cs_pc', 'next')
    expect(api.log).toContain('command:cs_pc:next')
  })

  it('playHereFrom() plays the remote track locally and pauses the remote', async () => {
    const api = fakeApi([session({ id: 'cs_pc' })])
    const player = fakePlayer()
    const store = createConnectStore({
      api, player, deviceName: 'X', platform: 'web',
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    await store.getState().start()
    await store.getState().refresh()
    await store.getState().playHereFrom('cs_pc')
    expect(player.calls).toContain('playTracks')
    expect(player.calls).toContain('seek:30')
    expect(api.log).toContain('command:cs_pc:pause')
    await store.getState().stop()
  })

  it('does nothing when inactive (active=false until start)', () => {
    const store = createConnectStore({
      api: fakeApi(), player: fakePlayer(), deviceName: 'X', platform: 'web',
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    expect(store.getState().active).toBe(false)
    expect(store.getState().selfId).toBeNull()
  })

  it('playContext resolves ids and plays them locally; queue commands add to the user queue', async () => {
    const resolveTracks = async (ids: string[]) => ids.map((id) => track(id))
    const player = fakePlayer()
    const store = createConnectStore({
      api: fakeApi(), player, deviceName: 'X', platform: 'web', resolveTracks,
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    await store.getState().start()
    const es = FakeEventSource.instances[0]!
    es.emit({ type: 'command', kind: 'playContext', payload: { context: { type: 'album', id: 'a1', name: 'A' }, trackIds: ['x', 'y', 'z'], startIndex: 1, shuffle: true } })
    await vi.waitFor(() => expect(player.calls).toContain('playTracks'))
    expect((lastPlay[0] as { id: string }[]).map((t) => t.id)).toEqual(['x', 'y', 'z'])
    expect(lastPlay[1]).toBe(1)
    expect(lastPlay[3]).toEqual({ shuffle: true })
    es.emit({ type: 'command', kind: 'addToQueue', payload: { trackIds: ['q1', 'q2'] } })
    es.emit({ type: 'command', kind: 'playNext', payload: { trackIds: ['n1'] } })
    await vi.waitFor(() => expect(player.calls).toContain('addNext:n1'))
    expect(player.calls).toContain('addToQueue:q1,q2')
    es.emit({ type: 'command', kind: 'addToQueue', payload: { trackIds: 'bad' } })
    await Promise.resolve()
    expect(player.calls.filter((c) => c.startsWith('addToQueue'))).toHaveLength(1)
    await store.getState().stop()
  })

  it('setRemoteVolume updates the UI at once and throttles the commands', async () => {
    vi.useFakeTimers()
    volumes.length = 0
    const api = fakeApi([session({ id: 'cs_pc', state: { status: 'playing', track: track('r'), volume: 1 } })])
    const store = createConnectStore({
      api, player: fakePlayer(), deviceName: 'X', platform: 'web', volumeThrottleMs: 100,
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    await store.getState().start()
    await store.getState().refresh()
    await store.getState().control('cs_pc')
    for (const v of [0.9, 0.8, 0.7, 0.6, 0.5]) store.getState().setRemoteVolume(v)
    expect(store.getState().remote!.state.volume).toBe(0.5)
    expect(volumes.length).toBeLessThan(5)
    await vi.advanceTimersByTimeAsync(300)
    expect(volumes.at(-1)).toBe(0.5)
    await store.getState().stop()
  })
})

describe('with the native connection (Android)', () => {
  const hide = (hidden: boolean): void => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible')
    document.dispatchEvent(new Event('visibilitychange'))
  }
  function setup(kept: { id: string; volume?: number; muted?: boolean } = { id: '' }) {
    const api = fakeApi()
    const player = fakePlayer()
    let listener: (e: unknown) => void = () => undefined
    const native = {
      session: vi.fn(async () => kept),
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      setVolume: vi.fn(),
      onEvent: (l: (e: unknown) => void) => { listener = l }
    }
    const store = createConnectStore({
      api, player, deviceName: 'Phone', platform: 'android', native,
      makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
    })
    return { api, player, native, store, fire: (e: unknown) => listener(e) }
  }

  it('waits until the player has caught up, then registers and lets native hold the connection', async () => {
    const c = setup()
    await c.store.getState().start()
    expect(c.api.log).toEqual([])
    await c.store.getState().resume()
    expect(c.store.getState().selfId).toBe('cs_self')
    expect(c.native.attach).toHaveBeenCalledWith({ id: 'cs_self', name: 'Phone', platform: 'android' })
    expect(FakeEventSource.instances).toHaveLength(0)
    c.fire({ type: 'command', kind: 'pause', payload: {} })
    expect(c.player.calls).toContain('pause')
    await c.store.getState().stop()
    expect(c.native.detach).toHaveBeenCalled()
  })

  it('goes on with the session kept while the app was closed, and with its volume', async () => {
    const c = setup({ id: 'cs_kept', volume: 0.3, muted: false })
    await c.store.getState().start()
    await c.store.getState().resume()
    expect(c.store.getState().selfId).toBe('cs_kept')
    expect(c.api.log).not.toContain('register')
    expect(c.player.calls).toContain('volume:0.3')
    await c.store.getState().stop()
  })

  it('registers again when the server has forgotten the session', async () => {
    const c = setup({ id: 'cs_old' })
    c.api.connectHeartbeat = async () => { throw Object.assign(new Error('gone'), { status: 404 }) }
    await c.store.getState().start()
    await c.store.getState().resume()
    expect(c.store.getState().selfId).toBe('cs_self')
    await c.store.getState().stop()
  })

  it('leaves the reports to the player while it is not in front', async () => {
    const c = setup()
    await c.store.getState().start()
    await c.store.getState().resume()
    const reports = (): number => c.api.log.filter((l) => l === 'putState').length
    const before = reports()
    hide(true)
    ;(c.player.getState() as { volume: number }).volume = 0.1
    c.player.fire()
    expect(reports()).toBe(before)
    hide(false)
    await c.store.getState().resume()
    expect(reports()).toBe(before + 1)
    await c.store.getState().stop()
  })
})

it('asks for the commands missed while the stream was down', async () => {
  vi.useFakeTimers()
  const api = fakeApi()
  const asked: (string | undefined)[] = []
  api.connectEventsUrl = async (_id, last) => { asked.push(last); return 'https://x/events' }
  const store = createConnectStore({ api, player: fakePlayer(), deviceName: 'PC', platform: 'web', makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource })
  await store.getState().start()
  FakeEventSource.instances[0]!.onmessage?.({ data: '{"type":"command","kind":"play"}', lastEventId: '42' } as MessageEvent)
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  expect(asked).toEqual(['', '42'])
  await store.getState().stop()
})

it('keeps the order of the songs queued from another device, however long each takes to find', async () => {
  const player = fakePlayer()
  const waits: Record<string, number> = { a: 30, b: 0 }
  const store = createConnectStore({
    api: fakeApi(), player, deviceName: 'PC', platform: 'web',
    resolveTracks: async ([id]) => { await new Promise((r) => setTimeout(r, waits[id!])); return [track(id!)] },
    makeEventSource: (u) => new FakeEventSource(u) as unknown as EventSource
  })
  await store.getState().start()
  for (const id of ['a', 'b']) FakeEventSource.instances[0]!.emit({ type: 'command', kind: 'addToQueue', payload: { trackIds: [id] } })
  await vi.waitFor(() => expect(player.calls).toHaveLength(2))
  expect(player.calls).toEqual(['addToQueue:a', 'addToQueue:b'])
  await store.getState().stop()
})
