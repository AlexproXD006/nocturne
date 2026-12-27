import { describe, expect, it, vi } from 'vitest'
import type { Track } from '../../src/renderer/src/api/types'
import { createQueueRefresher, linkExpiry, staleTrackIds } from '../../src/renderer/src/lib/queueRefresh'

const NOW = 1_800_000_000_000
const DAY = 86_400
const song = (id: string, left: number | null): Track => ({
  id, title: id, artists: [], album: null, duration: 1,
  artwork: left === null ? [] : [{ url: `https://x/v1/media/art/${id}?s=64&sig=a&exp=${NOW / 1000 + left}` }]
})

describe('queue refresh', () => {
  it('reads when a link runs out', () => {
    expect(linkExpiry('https://x/a?sig=1&exp=123')).toBe(123)
    expect(linkExpiry('https://x/a.jpg')).toBeNull()
  })

  it('picks library songs whose cover is gone or about to go, once each', () => {
    const list = [song('old', -DAY), song('old', -DAY), song('soon', 3600), song('fine', 6 * DAY), song('bare', null), song('yt:abc', -DAY)]
    expect(staleTrackIds(list, NOW)).toEqual(['old', 'soon'])
  })

  it('asks in batches, applies the answers and waits before trying again', async () => {
    let now = NOW
    const tracks = Array.from({ length: 501 }, (_, i) => song(`t${i}`, -1))
    const lookup = vi.fn(async (ids: string[]) => ids.map((id) => song(id, 6 * DAY)))
    const apply = vi.fn()
    const r = createQueueRefresher({ tracks: () => tracks, lookup, apply, now: () => now })
    await Promise.all([r.run(), r.run()])
    expect(lookup.mock.calls.map(([ids]) => ids.length)).toEqual([500, 1])
    expect(apply).toHaveBeenCalledTimes(2)
    await r.run()
    expect(lookup).toHaveBeenCalledTimes(2)
    now += 11 * 60_000
    lookup.mockRejectedValueOnce(new Error('offline'))
    await r.run()
    expect(lookup).toHaveBeenCalledTimes(3)
  })
})
