import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPlayerStore } from '@/store/player'
import { createTogetherStore, type TogetherApi } from '@/store/together'
import { COOLDOWN_MS, createServerClock, driftStep, noDrift, positionAt, SETTLE_MS, type DriftMemory } from '@/player/together'
import { currentItem } from '@/player/queue'
import type { TogetherEvent, TogetherReport, TogetherRoom, TogetherState } from '@/api/types'
import { track, tracks } from '../helpers/fixtures'
import { FakeEngine } from '../helpers/fake-engine'

/** The server's clock is this far ahead of the device's. */
const AHEAD = 7000

class FakeEventSource {
  static all: FakeEventSource[] = []
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  constructor(readonly url: string) {
    FakeEventSource.all.push(this)
  }
  close(): void {
    this.closed = true
  }
  emit(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify({ now: Date.now() + AHEAD, ...event } as unknown as TogetherEvent) } as MessageEvent)
  }
}
const stream = (): FakeEventSource => FakeEventSource.all.at(-1)!

const person = (id: string, name: string) => ({ id, name, avatar: [] })
const ana = person('ana', 'Ana')
const leo = person('leo', 'Leo')

function room(me: 'host' | 'guest', state: TogetherState | null = null): TogetherRoom {
  return { code: 'code-123', host: ana, people: [ana, leo], state, me, url: 'https://x/app/?juntos=code-123', now: Date.now() + AHEAD }
}
const at = (id: string, seconds: number, over: Partial<TogetherState> = {}): TogetherState => ({
  trackId: id, track: track(id), positionMs: seconds * 1000, playing: true, at: Date.now() + AHEAD, ...over
})

function setup() {
  const engine = new FakeEngine()
  const player = createPlayerStore({
    createEngine: (events) => {
      engine.events = events
      return engine
    },
    resolveStream: async (id) => ({ url: `https://s/${id}`, expiresAt: '2100-01-01T00:00:00Z' }) as never,
    getCrossfade: () => 0
  })
  engine.load.mockImplementation((key, _url, opts) => {
    engine.currentKey = key
    engine.currentTime = opts?.startAt ?? 0
    engine.duration = 200
    if (opts?.autoplay !== false) queueMicrotask(() => engine.events.onPlaying())
  })
  engine.play.mockImplementation(async () => (engine.events.onPlaying(), undefined))
  engine.seek.mockImplementation((s: number) => {
    engine.currentTime = s
    engine.events.onTime(s, 200)
    return undefined
  })
  const reports: TogetherReport[] = []
  const api = {
    together: vi.fn(async () => ({ room: room('host') as TogetherRoom | null, invites: [], now: Date.now() + AHEAD })),
    createTogether: vi.fn(async () => room('host')),
    joinTogether: vi.fn(async (_code: string) => room('guest')),
    leaveTogether: vi.fn(async () => undefined),
    reportTogether: vi.fn(async (_code: string, r: TogetherReport) => void reports.push(r)),
    suggestTogether: vi.fn(async () => undefined),
    togetherEventsUrl: vi.fn(async (code: string) => `https://x/${code}/events`),
    track: vi.fn(async (id: string) => track(id))
  } satisfies TogetherApi
  let connect = { controlling: null as string | null, remote: null as { name: string } | null, selfId: 'cs_1' }
  const listeners = new Set<(s: unknown, p: unknown) => void>()
  const setRate = vi.fn()
  const notify = vi.fn()
  const store = createTogetherStore({
    api,
    player,
    connect: { getState: () => connect as never, subscribe: ((fn: never) => (listeners.add(fn), () => undefined)) as never },
    position: () => engine.currentTime,
    canRate: () => true,
    setRate,
    notify,
    makeEventSource: (url) => new FakeEventSource(url) as unknown as EventSource
  })
  const control = (name: string | null): void => {
    const prev = connect
    connect = { ...connect, controlling: name, remote: name === null ? null : { name } }
    listeners.forEach((fn) => fn(connect, prev))
  }
  /** Lets time pass while the song goes on. */
  const run = async (seconds: number, speed = 1): Promise<void> => {
    for (let i = 0; i < seconds * 4; i++) {
      const sounding = player.getState().status === 'playing'
      if (sounding) engine.currentTime += 0.25 * speed
      await vi.advanceTimersByTimeAsync(250)
      if (sounding) engine.events.onTime(engine.currentTime, 200)
    }
  }
  const join = async (state: TogetherState | null): Promise<void> => {
    api.joinTogether.mockImplementation(async () => room('guest', state))
    await store.getState().join('code-123')
    await vi.advanceTimersByTimeAsync(0)
  }
  const now = (): string | undefined => currentItem(player.getState().queue)?.track.id
  return { engine, player, api, reports, store, setRate, notify, control, run, join, now }
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeEventSource.all = []
})
afterEach(() => vi.useRealTimers())

describe('the clock of the server', () => {
  it('believes the quickest answer, and forgets old ones', () => {
    let local = 1000
    const clock = createServerClock(() => local)
    expect(clock.now()).toBe(1000)
    clock.sample(6000, 0, 1000) // slow: somewhere around +5500
    clock.sample(6010, 990, 1010) // quick: +5010
    expect(clock.now()).toBe(6010)
    local = 10 * 60_000
    clock.sample(local + 100, local - 400, local)
    expect(clock.now()).toBe(local + 300)
  })

  it('a song goes on only while it plays', () => {
    expect(positionAt({ positionMs: 5000, playing: true, at: 1000 }, 3000)).toBe(7)
    expect(positionAt({ positionMs: 5000, playing: false, at: 1000 }, 3000)).toBe(5)
    expect(positionAt({ positionMs: 5000, playing: true, at: 1000 }, 900)).toBe(5)
  })
})

describe('drift', () => {
  const step = (position: number, over: { memory?: DriftMemory; now?: number; canRate?: boolean } = {}) =>
    driftStep(over.memory ?? noDrift, { position, target: 100, now: over.now ?? 100_000, canRate: over.canRate ?? true })

  it('leaves alone what nobody notices', () => {
    expect(step(100.04)).toEqual({ memory: noDrift, seek: null, rate: 1 })
    expect(step(100.25, { canRate: false })).toMatchObject({ seek: null, rate: 1 })
  })

  it('makes up for a little with the speed, never more than 4 %', () => {
    expect(step(100.1).rate).toBeCloseTo(0.975)
    expect(step(99.6)).toMatchObject({ seek: null, rate: 1.04 })
  })

  it('jumps when it is far, or when the speed cannot be changed', () => {
    expect(step(98)).toMatchObject({ seek: 100, rate: 1 })
    expect(step(100.35, { canRate: false }).seek).toBe(100)
  })

  it('waits after a jump, longer each time, and learns how late it comes back', () => {
    const first = step(98)
    const later = (ms: number, position: number, memory: DriftMemory) => step(position, { memory, now: memory.jumpedAt! + ms, canRate: false })
    expect(later(SETTLE_MS - 1, 90, first.memory)).toEqual({ memory: first.memory, seek: null, rate: 1 })
    const measured = later(SETTLE_MS, 99.4, first.memory)
    expect(measured.seek).toBeNull()
    expect(measured.memory.lead).toBeCloseTo(0.6)
    const second = later(COOLDOWN_MS, 99.4, measured.memory)
    expect(second.seek).toBeCloseTo(100.6)
    expect(later(COOLDOWN_MS + 1, 95, second.memory).seek).toBeNull()
    expect(later(COOLDOWN_MS * 2, 95, second.memory).seek).not.toBeNull()
    // In time again: the next one does not wait.
    expect(later(SETTLE_MS, 100, second.memory).memory.misses).toBe(0)
  })
})

describe('host', () => {
  it('tells the song at once, then changes, jumps and pauses, and every ten seconds that it goes on', async () => {
    const { player, reports, store, run, engine } = setup()
    await player.getState().playTracks(tracks(3))
    await run(2)
    await store.getState().host()
    await run(0.25)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ trackId: 't0', playing: true, positionMs: 2000, session: 'cs_1' })
    expect(Math.abs(reports[0]!.at - (Date.now() + AHEAD))).toBeLessThan(500)

    reports.length = 0
    await run(5)
    expect(reports).toHaveLength(0) // it goes as they expect
    await run(5)
    expect(reports).toHaveLength(1)

    reports.length = 0
    player.getState().seek(90)
    await vi.advanceTimersByTimeAsync(0)
    expect(reports).toMatchObject([{ trackId: 't0', positionMs: 90_000, playing: true }])
    player.getState().pause()
    await vi.advanceTimersByTimeAsync(0)
    expect(reports.at(-1)).toMatchObject({ playing: false })
    await player.getState().next()
    await vi.advanceTimersByTimeAsync(0)
    expect(reports.at(-1)).toMatchObject({ trackId: 't1', playing: true, positionMs: 0 })

    reports.length = 0
    engine.events.onWaiting()
    await vi.advanceTimersByTimeAsync(1000)
    expect(reports).toHaveLength(0) // a hiccup
    await vi.advanceTimersByTimeAsync(1000)
    expect(reports).toMatchObject([{ playing: false }])
    engine.events.onPlaying()
    await vi.advanceTimersByTimeAsync(0)
    expect(reports.at(-1)).toMatchObject({ playing: true })
  })

  it('puts a suggested song next', async () => {
    const { player, store, notify } = setup()
    await player.getState().playTracks(tracks(2))
    await store.getState().host()
    await vi.advanceTimersByTimeAsync(0)
    stream().emit({ type: 'suggest', trackId: 'x', track: track('x'), person: leo })
    stream().emit({ type: 'suggest', trackId: 'yt:abc', track: null, person: leo })
    await vi.advanceTimersByTimeAsync(0)
    expect(notify.mock.calls[0]![0]).toBe('Leo suggests Title x')
    expect(store.getState().suggestions.map((s) => s.track.id)).toEqual(['yt:abc', 'x'])
    ;(notify.mock.calls[0]![2] as { action: { run(): void } }).action.run()
    expect(player.getState().queue.items.map((i) => i.track.id)).toEqual(['t0', 'x', 't1'])
    expect(store.getState().suggestions).toHaveLength(1)
  })

  it('keeps its music when it ends the group', async () => {
    const { player, store, api, run, now } = setup()
    await player.getState().playTracks(tracks(2))
    await store.getState().host()
    await run(1)
    store.getState().leave()
    expect(api.leaveTogether).toHaveBeenCalledWith('code-123')
    expect(store.getState().room).toBeNull()
    expect(stream().closed).toBe(true)
    expect([player.getState().status, now()]).toEqual(['playing', 't0'])
    api.reportTogether.mockClear()
    await run(12)
    expect(api.reportTogether).not.toHaveBeenCalled()
  })
})

describe('guest', () => {
  it('plays the song of the group where it is', async () => {
    const { store, join, now, player, engine } = setup()
    await join(at('s1', 30, { at: Date.now() + AHEAD - 2000 }))
    expect(store.getState().room?.me).toBe('guest')
    expect(now()).toBe('s1')
    expect(player.getState().status).toBe('playing')
    expect(engine.load.mock.calls.at(-1)![2]).toMatchObject({ autoplay: true })
    expect(engine.load.mock.calls.at(-1)![2]!.startAt).toBeCloseTo(32, 1)
  })

  it('follows changes, pauses and jumps of the host', async () => {
    const { join, now, player, engine, run } = setup()
    await join(at('s1', 30))
    await run(3)
    stream().emit({ type: 'state', state: at('s1', 33.2, { playing: false }) })
    expect(player.getState().status).toBe('paused')
    stream().emit({ type: 'state', state: at('s1', 120) })
    expect(player.getState().status).toBe('playing')
    expect(engine.currentTime).toBeCloseTo(120, 0)
    await run(1)
    stream().emit({ type: 'state', state: at('s1', 10) })
    expect(engine.currentTime).toBeCloseTo(10, 0)
    stream().emit({ type: 'state', state: at('s2', 0, { playing: false }) })
    await vi.advanceTimersByTimeAsync(0)
    expect([now(), player.getState().status]).toEqual(['s2', 'paused'])
    stream().emit({ type: 'state', state: null })
    expect(player.getState().status).toBe('paused')
  })

  it('stays in time without jumping when it lags a little', async () => {
    const { join, setRate, engine, run } = setup()
    await join(at('s1', 30))
    engine.seek.mockClear()
    await run(20, 0.99)
    expect(engine.seek).not.toHaveBeenCalled()
    expect(setRate.mock.calls.some(([r]) => r > 1)).toBe(true)
  })

  it('does not jump again and again when that does not help', async () => {
    const { join, engine, run } = setup()
    await join(at('s1', 0))
    engine.seek.mockClear()
    engine.seek.mockImplementation(() => undefined) // a player that cannot get there
    engine.currentTime = 0
    await run(60, 0.5)
    expect(engine.seek.mock.calls.length).toBeLessThanOrEqual(5)
  })

  it('waits at the end of the song, and goes on with the next one', async () => {
    const { join, player, engine, store, now } = setup()
    await join(at('s1', 198))
    engine.currentTime = 200
    engine.events.onTime(200, 200)
    engine.events.onEnded()
    await vi.advanceTimersByTimeAsync(1000)
    expect(player.getState().status).toBe('paused')
    expect(store.getState().held).toBe(false)
    stream().emit({ type: 'state', state: at('s2', 0) })
    await vi.advanceTimersByTimeAsync(0)
    expect([now(), player.getState().status]).toEqual(['s2', 'playing'])
  })

  it('can pause here while the group goes on, and catch up', async () => {
    const { join, player, engine, store, run, now } = setup()
    await join(at('s1', 30))
    await run(2)
    player.getState().pause()
    expect(store.getState().held).toBe(true)
    await run(3)
    stream().emit({ type: 'state', state: at('s2', 40) })
    await vi.advanceTimersByTimeAsync(0)
    expect([now(), player.getState().status]).toEqual(['s2', 'paused'])
    await run(10)
    player.getState().play()
    expect(store.getState().held).toBe(false)
    await run(2)
    expect(engine.currentTime).toBeCloseTo(52, 0)
  })

  it('gives back their own queue, paused where it was', async () => {
    const { join, player, store, engine, api, run, now } = setup()
    await player.getState().playTracks(tracks(3), 1)
    player.getState().setRepeat('one')
    engine.seek(77)
    const own = player.getState().queue
    await join(at('s1', 30))
    expect(player.getState().queue.repeat).toBe('off')
    await run(2)
    // What they add meanwhile is for later.
    player.getState().addToQueue([track('mine')])
    expect(player.getState().queue.items).toHaveLength(1)
    expect(now()).toBe('s1')
    store.getState().leave()
    const s = player.getState()
    expect(s.queue.items.map((i) => i.track.id)).toEqual(['t0', 't1', 'mine', 't2'])
    expect(s.queue.items[1]!.uid).toBe(currentItem(own)!.uid)
    expect([s.queue.repeat, s.position, s.status === 'playing']).toEqual(['one', 77, false])
    expect(api.leaveTogether).toHaveBeenCalled()
    s.play()
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.load.mock.calls.at(-1)![2]).toMatchObject({ startAt: 77 })
  })

  it('leaves when they put something else on, and lets it play', async () => {
    const { join, player, store, api, notify, now } = setup()
    await join(at('s1', 30))
    await player.getState().playTracks([track('mine')])
    expect(store.getState().room).toBeNull()
    expect(api.leaveTogether).toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith('You left the group')
    expect([now(), player.getState().status]).toEqual(['mine', 'playing'])
  })

  it('finds a streamed song by its id, and says it when it can not', async () => {
    const { join, store, player, api, now } = setup()
    await join(at('yt:abc', 10, { track: null }))
    expect(now()).toBe('yt:abc')
    api.track.mockRejectedValueOnce(new Error('no'))
    stream().emit({ type: 'state', state: at('yt:def', 0, { track: null }) })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getState().missing).toBe(true)
    expect(player.getState().status).toBe('paused')
    stream().emit({ type: 'state', state: at('s2', 0) })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getState().missing).toBe(false)
    expect(now()).toBe('s2')
  })
})

describe('the end', () => {
  it('stops with the group, with the own queue back', async () => {
    const { join, player, store, notify, now } = setup()
    await player.getState().playTracks(tracks(1))
    await join(at('s1', 30))
    stream().emit({ type: 'end', reason: 'host' })
    expect(store.getState().room).toBeNull()
    expect(notify).toHaveBeenCalledWith('Ana ended the group')
    expect([now(), player.getState().status === 'playing']).toEqual(['t0', false])
  })

  it('comes back after a cut, and gives up when the group is gone', async () => {
    const { join, store, api, notify, player } = setup()
    await join(at('s1', 30))
    stream().onerror!()
    expect(FakeEventSource.all).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(3000)
    expect(FakeEventSource.all).toHaveLength(2)
    expect(player.getState().status).toBe('playing')
    api.joinTogether.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }))
    stream().onerror!()
    await vi.advanceTimersByTimeAsync(3000)
    expect(store.getState().room).toBeNull()
    expect(notify).toHaveBeenCalledWith('This group is no longer open')
  })

  it('gives up after minutes without connection', async () => {
    const { join, store, api, notify } = setup()
    await join(at('s1', 30))
    api.joinTogether.mockRejectedValue(new Error('offline'))
    stream().onerror!()
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expect(store.getState().room).not.toBeNull()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(store.getState().room).toBeNull()
    expect(notify).toHaveBeenCalledWith('The connection with the group was lost')
  })

  it('is not possible while controlling another device', async () => {
    const { store, api, control, notify, join } = setup()
    control('PC')
    await expect(store.getState().host()).rejects.toThrow('PC')
    expect(api.createTogether).not.toHaveBeenCalled()
    control(null)
    await join(at('s1', 30))
    control('PC')
    expect(store.getState().room).toBeNull()
    expect(notify).toHaveBeenCalledWith('You left the group to control another device')
  })

  it('an answer that comes after signing out opens nothing', async () => {
    const { store, api } = setup()
    let answer!: (r: TogetherRoom) => void
    api.createTogether.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const going = store.getState().host()
    store.getState().drop()
    answer(room('host'))
    await going
    expect(store.getState().room).toBeNull()
    expect(FakeEventSource.all).toHaveLength(0)
  })
})
