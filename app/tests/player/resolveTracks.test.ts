import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/errors'
import { compactResolved, resolveTracks, type TrackSource } from '@/player/resolveTracks'
import { track } from '../helpers/fixtures'

function source(over: Partial<TrackSource> = {}): TrackSource & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    track: vi.fn(async (id: string) => {
      calls.push(`track:${id}`)
      if (id.startsWith('missing')) throw new Error('404')
      return track(id)
    }),
    album: vi.fn(async (id: string) => { calls.push(`album:${id}`); return { id, tracks: [track('a1'), track('a2')] } as never }),
    playlist: vi.fn(async (id: string) => { calls.push(`playlist:${id}`); return { id, tracks: [track('p1')] } as never }),
    artist: vi.fn(async (id: string) => { calls.push(`artist:${id}`); return { id, topTracks: [track('r1')] } as never }),
    libraryTracks: vi.fn(async (offset: number) => {
      calls.push(`liked:${offset}`)
      return { items: offset === 0 ? [track('l1')] : [track('l2')], offset, limit: 200, total: 400 }
    }),
    librarySongs: vi.fn(async () => ({ items: [], offset: 0, limit: 200, total: 0 })),
    artistTracks: vi.fn(async (id: string, offset: number) => {
      calls.push(`artistTracks:${id}:${offset}`)
      return { items: offset === 0 ? [track('r1')] : [track('r2')], offset, limit: 200, total: 400 }
    }),
    ...over
  }
}

describe('resolveTracks', () => {
  it('uses known tracks and the album before single lookups, aligned with the input', async () => {
    const api = source()
    const out = await resolveTracks(['a2', 'k', 'x', 'missing1'], api, { context: { type: 'album', id: 'al' }, known: [track('k')] })
    expect(out.map((t) => t?.id ?? null)).toEqual(['a2', 'k', 'x', null])
    expect(api.calls).toEqual(['album:al', 'track:x', 'track:missing1'])
  })

  it('pages the liked library until every id is found', async () => {
    const api = source()
    const out = await resolveTracks(['l2', 'l1'], api, { context: { type: 'library', id: 'liked' } })
    expect(out.map((t) => t?.id)).toEqual(['l2', 'l1'])
    expect(api.calls).toEqual(['liked:0', 'liked:200'])
  })

  it('falls back to single lookups when the context request fails, and caps them', async () => {
    const api = source({ playlist: vi.fn(async () => { throw new Error('boom') }) })
    const out = await resolveTracks(['a', 'b', 'c'], api, { context: { type: 'playlist', id: 'p' }, maxLookups: 2 })
    expect(out.map((t) => t?.id ?? null)).toEqual(['a', 'b', null])
  })
})

describe('resolveTracks with the catalog', () => {
  it('rebuilds an artist queue from every song, not only the popular ones', async () => {
    const api = source()
    const out = await resolveTracks(['r2', 'r1'], api, { context: { type: 'artist', id: 'ar' }, catalog: true })
    expect(out.map((t) => t?.id)).toEqual(['r2', 'r1'])
    expect(api.calls).toEqual(['artistTracks:ar:0', 'artistTracks:ar:200'])
  })

  it('pages the songs of a genre', async () => {
    const librarySongs = vi.fn(async (offset: number) => ({ items: [track('g1')], offset, limit: 200, total: 1 }))
    const api = source({ librarySongs })
    const out = await resolveTracks(['g1'], api, { context: { type: 'library', id: 'genre:Rap/Hip Hop' }, catalog: true })
    expect(out.map((t) => t?.id)).toEqual(['g1'])
    expect(librarySongs).toHaveBeenCalledWith(0, 200, undefined, 'Rap/Hip Hop')
    expect(api.calls).toEqual([])
  })

  it('asks as before without the capability', async () => {
    const api = source()
    await resolveTracks(['r1'], api, { context: { type: 'artist', id: 'ar' } })
    await resolveTracks(['g1'], api, { context: { type: 'library', id: 'genre:Pop' } })
    expect(api.calls).toEqual(['artist:ar', 'track:g1'])
    expect(api.librarySongs).not.toHaveBeenCalled()
  })
})

describe('looking many songs up at once', () => {
  it('asks in batches and leaves the streamed songs to the single lookups', async () => {
    const api = source()
    const lookupTracks = vi.fn(async (ids: string[]) => ({ items: ids.filter((id) => id !== 'gone').map((id) => track(id)) }))
    const ids = [...Array.from({ length: 501 }, (_, i) => `s${i}`), 'yt:abc']
    const out = await resolveTracks(ids, { ...api, lookupTracks }, { lookup: true })
    expect(lookupTracks.mock.calls.map(([b]) => b.length)).toEqual([500, 1])
    expect(out.slice(0, 501).every(Boolean)).toBe(true)
    expect(api.calls).toEqual(['track:yt:abc'])
  })

  it('waits for the network to come back, but not for a song that is gone', async () => {
    vi.useFakeTimers()
    try {
      const lookupTracks = vi.fn(async (ids: string[]) => ({ items: ids.map((id) => track(id)) }))
      lookupTracks.mockRejectedValueOnce(new ApiError('network', 'offline')).mockRejectedValueOnce(new ApiError('network', 'offline'))
      const found = resolveTracks(['a'], { ...source(), lookupTracks }, { lookup: true })
      await vi.advanceTimersByTimeAsync(4000)
      expect((await found).map((t) => t?.id)).toEqual(['a'])
      const one = vi.fn(async () => { throw new ApiError('not_found', 'gone', 404) })
      expect(await resolveTracks(['b'], { ...source(), track: one })).toEqual([null])
      expect(one).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('compactResolved', () => {
  it('drops missing tracks and keeps the start track', () => {
    const r = compactResolved([track('a'), null, track('c'), track('d')], 2)
    expect(r.tracks.map((t) => t.id)).toEqual(['a', 'c', 'd'])
    expect(r.startIndex).toBe(1)
  })
  it('moves to the next available track when the start one is missing', () => {
    expect(compactResolved([track('a'), null, track('c')], 1).startIndex).toBe(1)
    expect(compactResolved([track('a'), null], 1).startIndex).toBe(0)
  })
})
