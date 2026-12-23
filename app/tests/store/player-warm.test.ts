import { describe, expect, it, vi } from 'vitest'
import { createPlayerStore, type PlayerDeps } from '@/store/player'
import type { StreamInfo } from '@/api/types'
import { FakeEngine } from '../helpers/fake-engine'
import { flush } from '../helpers/http'
import { track, tracks } from '../helpers/fixtures'

function setup(over: Partial<PlayerDeps> = {}) {
  const engine = new FakeEngine()
  const resolveStream = vi.fn(async (id: string): Promise<StreamInfo> => ({ url: `https://s/${id}.mp3`, expiresAt: new Date(Date.now() + 600_000).toISOString() }))
  const store = createPlayerStore({
    createEngine: (events) => ((engine.events = events), engine),
    resolveStream,
    getCrossfade: () => 0,
    ...over
  })
  return { store, s: () => store.getState(), engine, resolveStream }
}

describe('warm (intent to play)', () => {
  it('resolves the stream and pre-buffers it on the standby deck', async () => {
    const { s, engine, resolveStream } = setup()
    s().warm('t9')
    await flush()
    expect(resolveStream).toHaveBeenCalledWith('t9')
    expect(engine.preload).toHaveBeenCalledWith('warm:t9', 'https://s/t9.mp3')
  })

  it('the following play reuses the resolved URL (no second round trip)', async () => {
    const { s, engine, resolveStream } = setup()
    const list = tracks(3)
    s().warm(list[1]!.id)
    await flush()
    await s().playTracks(list, 1)
    expect(resolveStream).toHaveBeenCalledTimes(1)
    expect(engine.load).toHaveBeenCalledWith(expect.any(String), `https://s/${list[1]!.id}.mp3`, expect.anything())
  })

  it('skips the current track, unplayable tracks and repeated calls in flight', async () => {
    const { s, engine, resolveStream } = setup({ isPlayable: (id) => id !== 'off' })
    const list = tracks(2)
    await s().playTracks(list, 0)
    resolveStream.mockClear()
    s().warm(list[0]!.id)
    s().warm('off')
    s().warm('x1')
    s().warm('x1')
    await flush()
    expect(resolveStream.mock.calls.map((c) => c[0])).toEqual(['x1'])
    expect(engine.preload).toHaveBeenCalledTimes(1)
  })

  it('keeps the standby deck for the upcoming track near the end of the current one', async () => {
    const { s, engine, resolveStream } = setup()
    await s().playTracks(tracks(2), 0)
    engine.events.onPlaying()
    engine.events.onTime(190, 200)
    await flush()
    engine.preload.mockClear()
    resolveStream.mockClear()
    s().warm(track('late').id)
    await flush()
    expect(resolveStream).not.toHaveBeenCalledWith('late')
    expect(engine.preload).not.toHaveBeenCalledWith('warm:late', expect.any(String))
  })

  it('Android: delegates to the native prefetch instead of the web engine', async () => {
    const prefetchNative = vi.fn()
    const native = {
      setQueue: vi.fn(), play: vi.fn(), pause: vi.fn(), seek: vi.fn(), setVolume: vi.fn(), setRepeat: vi.fn(), setShuffle: vi.fn(),
      setPauseAtEnd: vi.fn(), stop: vi.fn(), setLiked: vi.fn(), auth: { get: vi.fn(async () => null), set: vi.fn(async () => undefined), refresh: vi.fn(), on: vi.fn(() => () => undefined) }, setLyricsInCar: vi.fn(),
      on: vi.fn(() => () => undefined), onEvent: vi.fn(() => () => undefined), getSnapshot: vi.fn(async () => null)
    }
    const { s, resolveStream } = setup({ native: native as unknown as PlayerDeps['native'], prefetchNative })
    s().warm('n1')
    await flush()
    expect(prefetchNative).toHaveBeenCalledWith('n1')
    expect(resolveStream).not.toHaveBeenCalledWith('n1')
  })
})
