import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import type { Track } from '@/api/types'
import { ApiError } from '@/api/errors'

const h = vi.hoisted(() => ({ trackClip: vi.fn(), allowed: true, caps: { trackClips: true, youtubeVideo: true } }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return { api: { trackClip: h.trackClip }, useSession: create(() => ({ server: { capabilities: h.caps } })) }
})
vi.mock('@/lib/youtube', () => ({ useYoutubeAllowed: () => h.allowed, isStreamed: (t: Track) => t.source === 'youtube' }))

import { forgetClips, useTrackClip } from '@/hooks/useTrackClip'

const song = (id: string, over: Partial<Track> = {}): Track => ({ id, title: 'T', artists: [], album: null, duration: 100, artwork: [], ...over }) as Track
const flush = (ms: number): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  forgetClips()
  h.allowed = true
})
afterEach(() => vi.useRealTimers())

describe('useTrackClip', () => {
  it('shows the video button only once the server has found the clip, and asks once per song', async () => {
    h.trackClip.mockResolvedValue({ videoId: 'v', sync: [] })
    const a = renderHook(({ t }) => useTrackClip(t), { initialProps: { t: song('a') } })
    expect(a.result.current).toBe(false)
    await flush(1300)
    expect(a.result.current).toBe(true)
    a.rerender({ t: song('b') })
    await flush(1300)
    a.rerender({ t: song('a') })
    expect(a.result.current).toBe(true)
    await flush(5000)
    expect(h.trackClip.mock.calls.map((c) => c[0])).toEqual(['a', 'b'])
  })

  it('keeps asking while the server is still looking', async () => {
    h.trackClip.mockResolvedValueOnce({ status: 'searching' }).mockResolvedValueOnce({ videoId: 'v', sync: [] })
    const { result } = renderHook(() => useTrackClip(song('a')))
    await flush(1300)
    expect(result.current).toBe(false)
    await flush(6100)
    expect(result.current).toBe(true)
  })

  it('no clip: remembered; an error: tried again later', async () => {
    h.trackClip.mockRejectedValueOnce(new ApiError('not_found', 'none', 404)).mockRejectedValueOnce(new ApiError('server', 'x', 502))
    const { result, rerender } = renderHook(({ t }) => useTrackClip(t), { initialProps: { t: song('none') } })
    await flush(1300)
    expect(result.current).toBe(false)
    for (const id of ['err', 'none', 'err']) {
      rerender({ t: song(id) })
      await flush(1300)
    }
    expect(h.trackClip.mock.calls.map((c) => c[0])).toEqual(['none', 'err', 'err'])
  })

  it('does not ask when skipping quickly, for streamed songs or without permission', async () => {
    const { rerender } = renderHook(({ t }) => useTrackClip(t), { initialProps: { t: song('a') } })
    await flush(300)
    rerender({ t: song('yt:x', { source: 'youtube' }) })
    await flush(3000)
    h.allowed = false
    rerender({ t: song('c') })
    await flush(3000)
    expect(h.trackClip).not.toHaveBeenCalled()
  })
})
