import { describe, expect, it, vi } from 'vitest'
import { createPlayerStore, type PlayerDeps } from '@/store/player'
import type { StreamInfo } from '@/api/types'
import { ApiError } from '@/api/errors'
import { isNetworkFailure } from '@/lib/offline/connectivity'
import { createQueue, currentItem } from '@/player/queue'
import { serializeSession } from '@/lib/playerSession'
import type { NativePlayer, NativePlayerEvent } from '@/platform/nativePlayerTypes'
import { NativeEngine } from '@/player/nativeEngine'
import { api, useConnect, useConnectivity, usePlayer, useSession } from '@/services'
import { FakeEngine } from '../helpers/fake-engine'
import { flush } from '../helpers/http'
import { tracks } from '../helpers/fixtures'

const T0 = Date.parse('2026-01-01T00:00:00Z')
const MINUTE = 60_000

/** A server that can go away: offline, only the `stored` tracks can play. */
function setup(over: Partial<PlayerDeps> = {}, stored: string[] = []) {
  const clock = { t: T0 }
  const net = { up: true }
  const engine = new FakeEngine()
  const resolveStream = vi.fn(async (id: string): Promise<StreamInfo> => {
    if (!net.up && !stored.includes(id)) throw new ApiError('network', 'down', 0)
    return { url: `https://s/${id}.mp3`, expiresAt: new Date(clock.t + 600_000).toISOString() }
  })
  const onInterrupted = vi.fn()
  const onNothingPlayable = vi.fn()
  const onError = vi.fn()
  const store = createPlayerStore({
    createEngine: (events) => {
      engine.events = events
      return engine
    },
    resolveStream,
    isPlayable: (id) => net.up || stored.includes(id),
    isConnectionError: isNetworkFailure,
    online: () => net.up,
    onInterrupted,
    onNothingPlayable,
    onError,
    getCrossfade: () => 0,
    now: () => clock.t,
    rng: () => 0,
    ...over
  })
  const s = () => store.getState()
  const cur = (): string | undefined => currentItem(s().queue)?.track.id
  return { store, s, engine, clock, net, resolveStream, onInterrupted, onNothingPlayable, onError, cur }
}

type Ctx = ReturnType<typeof setup>

const settle = (): Promise<void> => flush(20)

/** Playing the first of `n` tracks, 42 s in. */
async function playing(n = 3, over: Partial<PlayerDeps> = {}, stored: string[] = []): Promise<Ctx> {
  const c = setup(over, stored)
  await c.s().playTracks(tracks(n), 0)
  c.engine.events.onPlaying()
  c.engine.currentTime = 42
  c.engine.events.onTime(42, 200)
  c.engine.load.mockClear()
  c.resolveStream.mockClear()
  return c
}

/** The connection drops and the engine gives up on the current song. */
async function cut(c: Ctx): Promise<void> {
  c.net.up = false
  c.engine.events.onError('stream failed')
  await settle()
  c.engine.currentTime = 0
}

async function reconnect(c: Ctx): Promise<void> {
  c.net.up = true
  c.s().resumeInterrupted()
  await settle()
}

const loadedAt = (c: Ctx, startAt: number): void => {
  expect(c.engine.load).toHaveBeenCalledWith(currentItem(c.s().queue)!.uid, `https://s/${c.cur()}.mp3`, { autoplay: true, startAt })
}

describe('playback survives a lost connection', () => {
  it('keeps the same song, position and queue when the connection drops', async () => {
    const c = await playing()
    const queue = c.s().queue
    await cut(c)
    expect(c.s()).toMatchObject({ status: 'paused', position: 42, error: null })
    expect(c.s().interrupted).toEqual({ uid: currentItem(queue)!.uid, position: 42, at: T0 })
    expect(c.s().queue).toBe(queue)
    expect(c.onInterrupted).toHaveBeenCalledTimes(1)
    expect(c.onNothingPlayable).not.toHaveBeenCalled()
    expect(c.onError).not.toHaveBeenCalled()
  })

  it('treats a failed stream lookup the same way before connectivity notices', async () => {
    const c = await playing(3, { isPlayable: undefined, online: undefined })
    await cut(c)
    expect(c.s()).toMatchObject({ status: 'paused', position: 42, error: null })
    expect(c.s().interrupted?.position).toBe(42)
    expect(c.cur()).toBe('t0')
    expect(c.engine.stop).toHaveBeenCalled()
    expect(c.onInterrupted).toHaveBeenCalledTimes(1)
    await reconnect(c)
    loadedAt(c, 42)
  })

  it('loads the song again at that position when the connection returns', async () => {
    const c = await playing()
    await cut(c)
    await reconnect(c)
    loadedAt(c, 42)
    expect(c.resolveStream).toHaveBeenLastCalledWith('t0', true)
    c.engine.events.onPlaying()
    expect(c.s()).toMatchObject({ status: 'playing', interrupted: null })
  })

  it('does not start by itself after 11 minutes, but Play does', async () => {
    const c = await playing()
    await cut(c)
    c.clock.t += 11 * MINUTE
    await reconnect(c)
    expect(c.engine.load).not.toHaveBeenCalled()
    expect(c.s()).toMatchObject({ status: 'paused', position: 42 })
    c.s().play()
    await settle()
    loadedAt(c, 42)
  })

  it('does not start by itself when paused during the cut', async () => {
    const c = await playing()
    await cut(c)
    c.s().pause()
    await reconnect(c)
    expect(c.s().interrupted).toBeNull()
    expect(c.engine.load).not.toHaveBeenCalled()
  })

  it('does not retry into playback when the song fails after being paused', async () => {
    const c = await playing()
    c.s().pause()
    await cut(c)
    expect(c.s().interrupted).toBeNull()
    await reconnect(c)
    expect(c.engine.load).not.toHaveBeenCalled()
  })

  it('does not come back after a pause while the retry is still in flight', async () => {
    const c = await playing(3, { isPlayable: undefined })
    c.net.up = false
    c.engine.events.onError('stream failed')
    c.s().pause()
    await settle()
    expect(c.s().interrupted).toBeNull()
    expect(c.onInterrupted).not.toHaveBeenCalled()
  })

  it('tries on Play during the cut, warns once and plays when back', async () => {
    const c = await playing()
    await cut(c)
    c.clock.t += 11 * MINUTE
    c.s().play()
    await settle()
    expect(c.s().interrupted?.at).toBe(c.clock.t)
    expect(c.s().position).toBe(42)
    expect(c.onInterrupted).toHaveBeenCalledTimes(1)
    await reconnect(c)
    loadedAt(c, 42)
  })

  it('warns again for a new cut', async () => {
    const c = await playing()
    await cut(c)
    await reconnect(c)
    c.engine.events.onPlaying()
    await cut(c)
    expect(c.onInterrupted).toHaveBeenCalledTimes(2)
  })

  it('Play after the cut loads the song again', async () => {
    const c = await playing()
    await cut(c)
    c.net.up = true
    c.s().play()
    await settle()
    expect(c.engine.load).toHaveBeenCalledTimes(1)
    loadedAt(c, 42)
  })

  it('moves on to the first downloaded song further down the queue, from its start', async () => {
    const c = await playing(4, {}, ['t2'])
    await cut(c)
    expect(c.cur()).toBe('t2')
    expect(c.engine.load).toHaveBeenCalledWith(currentItem(c.s().queue)!.uid, 'https://s/t2.mp3', { autoplay: true, startAt: undefined })
    // The stored copy is wanted, not a forced trip to the server.
    expect(c.resolveStream).toHaveBeenLastCalledWith('t2')
  })

  it('a seek made during the cut is where it resumes', async () => {
    const c = await playing()
    await cut(c)
    c.s().seek(90)
    await reconnect(c)
    loadedAt(c, 90)
  })

  it.each([
    ['stop', (c: Ctx) => c.s().stop()],
    ['next', (c: Ctx) => void c.s().next()],
    ['previous', (c: Ctx) => void c.s().previous()],
    ['playItem', (c: Ctx) => void c.s().playItem(c.s().queue.items[0]!.uid)],
    ['playTracks', (c: Ctx) => void c.s().playTracks(tracks(2))]
  ])('%s forgets what was interrupted', async (_name, act) => {
    const c = await playing()
    await cut(c)
    c.net.up = true
    act(c)
    expect(c.s().interrupted).toBeNull()
  })

  it('a cold start with nothing playable still says so, on every Play', async () => {
    const c = setup()
    c.net.up = false
    await c.s().playTracks(tracks(3))
    c.s().play()
    await settle()
    expect(c.onNothingPlayable).toHaveBeenCalledTimes(2)
    expect(c.onInterrupted).not.toHaveBeenCalled()
  })
})

describe('pause while the address is on its way', () => {
  /** Holds the next address request back until released. */
  function hold(c: Ctx): () => Promise<void> {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const answer = c.resolveStream.getMockImplementation()!
    c.resolveStream.mockImplementationOnce(async (id) => {
      await gate
      return answer(id)
    })
    return async () => {
      release()
      await settle()
    }
  }

  async function staysPausedAndPlaysLater(c: Ctx, release: () => Promise<void>, startAt: number | undefined): Promise<void> {
    c.s().pause()
    await release()
    expect(c.engine.load).toHaveBeenCalledWith(currentItem(c.s().queue)!.uid, `https://s/${c.cur()}.mp3`, { autoplay: false, startAt })
    expect(c.s()).toMatchObject({ status: 'paused', interrupted: null })
    const asked = c.resolveStream.mock.calls.length
    const play = vi.spyOn(c.engine, 'play')
    c.s().play()
    await settle()
    expect(play).toHaveBeenCalled()
    expect(c.resolveStream).toHaveBeenCalledTimes(asked)
  }

  it('loads the next song paused', async () => {
    const c = await playing()
    const release = hold(c)
    void c.s().next()
    await staysPausedAndPlaysLater(c, release, undefined)
  })

  it('loads the resumed song paused', async () => {
    const c = await playing()
    await cut(c)
    const release = hold(c)
    await reconnect(c)
    await staysPausedAndPlaysLater(c, release, 42)
  })
})

describe('broken songs', () => {
  /** The engine fails the current song twice: the retry and then for good. */
  async function breakSong(c: Ctx): Promise<void> {
    c.engine.events.onError('broken')
    await settle()
    c.engine.events.onError('broken')
    await settle()
  }

  it('stops after five failures in a row', async () => {
    const c = await playing(8)
    for (let i = 0; i < 4; i++) await breakSong(c)
    expect(c.cur()).toBe('t4')
    c.engine.currentTime = 7
    await breakSong(c)
    expect(c.cur()).toBe('t4')
    expect(c.s()).toMatchObject({ status: 'error', error: 'broken', position: 7, interrupted: null })
  })

  it('a song that plays resets the count', async () => {
    const c = await playing(12)
    for (let i = 0; i < 4; i++) await breakSong(c)
    c.engine.events.onPlaying()
    await c.s().next()
    for (let i = 0; i < 4; i++) await breakSong(c)
    expect(c.cur()).toBe('t9')
    expect(c.s().status).toBe('loading')
  })

  it('a new queue gets its own retry and count', async () => {
    const c = await playing(8)
    for (let i = 0; i < 5; i++) await breakSong(c)
    await c.s().playTracks(tracks(8), 0)
    await breakSong(c)
    expect(c.cur()).toBe('t1')
  })
})

describe('reopening and other devices', () => {
  it('Play on a restored session loads it at its position', async () => {
    const queue = createQueue(tracks(3), 1, { rng: () => 0 })
    const c = setup({ loadSession: () => serializeSession(queue, 63, T0) })
    c.s().play()
    await settle()
    loadedAt(c, 63)
  })

  it('on Android, Play after an error sends the queue again', async () => {
    let listener: (e: NativePlayerEvent) => void = () => undefined
    const native = {
      setQueue: vi.fn(),
      play: vi.fn(),
      pause: vi.fn(),
      seek: vi.fn(),
      setVolume: vi.fn(),
      setRepeat: vi.fn(),
      setShuffle: vi.fn(),
      stop: vi.fn(),
      getSnapshot: vi.fn(async () => null),
      on: vi.fn((l: (e: NativePlayerEvent) => void) => {
        listener = l
        return () => undefined
      })
    }
    const n = native as unknown as NativePlayer
    const c = setup({ native: n, createEngine: () => new NativeEngine(n) })
    await c.s().playTracks(tracks(3))
    listener({ type: 'state', status: 'playing' })
    listener({ type: 'position', position: 30, duration: 200 })
    listener({ type: 'error', message: 'lost' })
    native.setQueue.mockClear()
    c.s().play()
    expect(native.setQueue).toHaveBeenCalledTimes(1)
    expect(native.setQueue.mock.calls[0]![2]).toMatchObject({ play: true, startAt: 30, reset: true })
  })

  /** Playing on Android, 30 s in, when the service loses the server. */
  async function nativeCut() {
    let emit: (e: NativePlayerEvent) => void = () => undefined
    const native = {
      setQueue: vi.fn(),
      pause: vi.fn(),
      setVolume: vi.fn(),
      setRepeat: vi.fn(),
      setShuffle: vi.fn(),
      getSnapshot: vi.fn(async () => null),
      on: vi.fn((l: (e: NativePlayerEvent) => void) => {
        emit = l
        return () => undefined
      })
    }
    const n = native as unknown as NativePlayer
    const c = setup({ native: n, createEngine: () => new NativeEngine(n) })
    await c.s().playTracks(tracks(3))
    emit({ type: 'state', status: 'playing' })
    emit({ type: 'position', position: 30, duration: 200 })
    native.setQueue.mockClear()
    emit({ type: 'error', message: 'lost', waiting: true })
    emit({ type: 'state', status: 'paused' })
    return { ...c, native, emit: (e: NativePlayerEvent) => emit(e) }
  }

  it('on Android, a service that waits for the server is an interruption, not an error', async () => {
    const c = await nativeCut()
    c.emit({ type: 'error', message: 'lost', waiting: true })
    expect(c.s()).toMatchObject({ status: 'paused', position: 30, error: null })
    expect(c.s().interrupted).toEqual({ uid: currentItem(c.s().queue)!.uid, position: 30, at: T0 })
    expect(c.onInterrupted).toHaveBeenCalledTimes(1)
    expect(c.onError).not.toHaveBeenCalled()
    c.s().play()
    expect(c.native.setQueue).toHaveBeenCalledTimes(1)
    expect(c.native.setQueue.mock.calls[0]![2]).toMatchObject({ play: true, startAt: 30, reset: true })
  })

  it('on Android, does not load again when the service resumed first', async () => {
    const c = await nativeCut()
    c.emit({ type: 'state', status: 'playing' })
    c.s().resumeInterrupted()
    expect(c.s()).toMatchObject({ status: 'playing', interrupted: null })
    expect(c.native.setQueue).not.toHaveBeenCalled()
  })

  it('a 502 from the proxy in the middle of a song waits for the server instead of skipping', async () => {
    const stream = vi.spyOn(api, 'stream').mockRejectedValue(ApiError.fromStatus(502))
    const queue = createQueue(tracks(2), 0)
    usePlayer.setState({ queue, status: 'paused', position: 42, interrupted: null, error: null })
    usePlayer.getState().play()
    await settle()
    expect(usePlayer.getState()).toMatchObject({ status: 'paused', position: 42, error: null })
    expect(usePlayer.getState().interrupted).toMatchObject({ uid: currentItem(queue)!.uid, position: 42 })
    stream.mockRestore()
  })

  it('coming back online asks the server about itself again', () => {
    const revalidate = vi.fn(async () => undefined)
    useSession.setState({ revalidate })
    useConnectivity.getState().setBrowser(false)
    expect(revalidate).not.toHaveBeenCalled()
    useConnectivity.getState().setBrowser(true)
    expect(revalidate).toHaveBeenCalledTimes(1)
  })

  it('reconnecting resumes here only when not controlling another device', () => {
    const resume = vi.fn()
    usePlayer.setState({ resumeInterrupted: resume })
    const bounce = (): void => {
      useConnectivity.getState().setBrowser(false)
      useConnectivity.getState().setBrowser(true)
    }
    useConnect.setState({ controlling: 'other' })
    bounce()
    expect(resume).not.toHaveBeenCalled()
    useConnect.setState({ controlling: null })
    bounce()
    expect(resume).toHaveBeenCalledTimes(1)
  })
})
