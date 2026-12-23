import { describe, expect, it, vi } from 'vitest'
import { createPlayerStore, toNativeItems } from '@/store/player'
import type { StreamInfo, Track } from '@/api/types'
import type { NativePlayer } from '@/platform/nativePlayerTypes'
import { NativeEngine } from '@/player/nativeEngine'
import { currentItem } from '@/player/queue'
import { createOfflineStore } from '@/store/offline'
import { memoryKv } from '@/platform/offline/kv'
import { createIdbBackend } from '@/platform/offline/idbBackend'
import { memoryMetaStore } from '@/platform/offline/meta'
import { FakeEngine } from '../helpers/fake-engine'
import { track } from '../helpers/fixtures'

const yt = (id: string): Track => ({
  id: `yt:${id}`,
  source: 'youtube',
  title: `Stream ${id}`,
  artists: [{ id: 'yt-artist:X', name: 'X' }],
  album: null,
  duration: 184,
  artwork: [{ url: 'https://s/art.jpg', width: 640 }],
  isOfficial: true
})

describe('streamed (YouTube) items in the player', () => {
  it('web: resolves the signed stream URL through the normal stream endpoint, mixed with library tracks', async () => {
    const engine = new FakeEngine()
    const resolveStream = vi.fn(async (id: string): Promise<StreamInfo> => ({ url: `https://srv/v1/${id}/signed.m4a`, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), mimeType: 'audio/mp4' }))
    const store = createPlayerStore({
      createEngine: (events) => {
        engine.events = events
        return engine
      },
      resolveStream,
      getCrossfade: () => 0,
      rng: () => 0
    })
    await store.getState().playTracks([track('lib1'), yt('abcdefghijk'), track('lib2')], 1)
    expect(currentItem(store.getState().queue)?.track.id).toBe('yt:abcdefghijk')
    expect(resolveStream).toHaveBeenCalledWith('yt:abcdefghijk')
    expect(engine.load.mock.calls[0]![1]).toBe('https://srv/v1/yt:abcdefghijk/signed.m4a')
  })

  it('does not report streamed plays when asked to (no history)', async () => {
    const { isStreamed } = await import('@/lib/streamed')
    expect(isStreamed(yt('abcdefghijk'))).toBe(true)
    expect(isStreamed({ id: 'yt:zzz' })).toBe(true)
    expect(isStreamed(track('t1'))).toBe(false)
  })

  it('android: the native queue carries the yt: id (the service resolves /v1/tracks/yt:<id>/stream to a signed m4a URL), never a JS-resolved URL', async () => {
    const n = {
      setQueue: vi.fn(), play: vi.fn(), pause: vi.fn(), seek: vi.fn(), setVolume: vi.fn(), setRepeat: vi.fn(), setShuffle: vi.fn(),
      setPauseAtEnd: vi.fn(), stop: vi.fn(), setLiked: vi.fn(), auth: { get: vi.fn(async () => null), set: vi.fn(async () => undefined), refresh: vi.fn(), on: vi.fn(() => () => undefined) }, setLyricsInCar: vi.fn(),
      getSnapshot: vi.fn(async () => null), on: vi.fn(() => () => undefined)
    } as unknown as NativePlayer & { setQueue: ReturnType<typeof vi.fn> }
    const resolveStream = vi.fn()
    const store = createPlayerStore({ native: n, createEngine: () => new NativeEngine(n), resolveStream, getCrossfade: () => 5, rng: () => 0 })
    await store.getState().playTracks([yt('abcdefghijk'), track('lib1')], 0)
    expect(resolveStream).not.toHaveBeenCalled()
    const [items] = (n.setQueue as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(items[0]).toMatchObject({ trackId: 'yt:abcdefghijk', title: 'Stream abcdefghijk', artist: 'X', artworkUrl: 'https://s/art.jpg', duration: 184 })
    expect(items[1]).toMatchObject({ trackId: 'lib1' })
    expect(toNativeItems(store.getState().queue)).toHaveLength(2)
  })
})

describe('offline store ignores streamed items', () => {
  function make() {
    localStorage.clear()
    const backend = createIdbBackend({ audio: memoryKv(), fetch: (async () => new Response(new Uint8Array(10))) as unknown as typeof fetch, now: () => 1, createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined, storage: null })
    const api = { stream: vi.fn(), offlineManifest: vi.fn(), playlist: vi.fn(), album: vi.fn(), mix: vi.fn() }
    const notify = vi.fn()
    const store = createOfflineStore({ backend, native: null, meta: memoryMetaStore(), api: api as never, online: () => true, unmetered: () => true, notify })
    return { store, api, notify }
  }

  it('download is refused with a hint (add to library instead)', async () => {
    const { store, api, notify } = make()
    await store.getState().init()
    await store.getState().downloadTracks([yt('abcdefghijk')])
    expect(api.offlineManifest).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('library'), 'info')
    expect(store.getState().transfers).toEqual({})
  })

  it('playing one never auto-caches it and playbackFor skips the tee', async () => {
    const { store, api } = make()
    await store.getState().init()
    vi.useFakeTimers()
    store.getState().onPlay(yt('abcdefghijk'))
    await vi.advanceTimersByTimeAsync(10_000)
    vi.useRealTimers()
    expect(api.stream).not.toHaveBeenCalled()
    const info = { url: 'https://srv/v1/youtube/abc/stream?sig=1', expiresAt: '2099-01-01T00:00:00Z' }
    expect(await store.getState().playbackFor('yt:abcdefghijk', async () => info, false)).toEqual(info)
  })
})
