import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'

const h = vi.hoisted(() => ({
  api: { youtubeSave: vi.fn(), youtubeJob: vi.fn(), me: vi.fn() },
  toasts: [] as { m: string; tone?: string }[]
}))

vi.mock('@/services', () => ({ api: h.api, useSession: (sel: (s: unknown) => unknown) => sel({ server: { capabilities: { youtubeStreaming: true } }, session: { user: { id: 'u1' } } }) }))
vi.mock('@/store/ui', () => ({ useUi: { getState: () => ({ toast: (m: string, tone?: string) => h.toasts.push({ m, tone }) }) } }))
void create

import { isStreamed, saveToLibrary, trackFromYoutube, useYoutubeSaves, youtubeVideoId } from '@/lib/youtube'

const result = { id: 'abcdefghijk', title: 'Enchule', artist: 'Rauw Alejandro', durationMs: 184000, thumbnail: 'https://i.ytimg.com/vi/abcdefghijk/hq720.jpg', isOfficial: true, inLibrary: null }

beforeEach(() => {
  vi.useFakeTimers()
  h.toasts.length = 0
  Object.values(h.api).forEach((f) => f.mockReset())
  useYoutubeSaves.setState({ busy: {}, saved: {} })
})
afterEach(() => vi.useRealTimers())

describe('streamed items', () => {
  it('maps a search result to a youtube Track', () => {
    const t = trackFromYoutube({ ...result, artwork: [{ url: 'https://s/art.jpg', width: 300 }] })
    expect(t).toMatchObject({ id: 'yt:abcdefghijk', source: 'youtube', title: 'Enchule', duration: 184, isOfficial: true, album: null })
    expect(t.artists[0]!.name).toBe('Rauw Alejandro')
    expect(t.artwork[0]!.url).toBe('https://s/art.jpg')
    expect(trackFromYoutube(result).artwork[0]!.url).toBe(result.thumbnail)
    expect(isStreamed(t)).toBe(true)
    expect(isStreamed({ id: 'plain', source: undefined })).toBe(false)
    expect(youtubeVideoId(t)).toBe('abcdefghijk')
  })
})

describe('saveToLibrary', () => {
  const track = trackFromYoutube(result)

  it('returns at once when the song is already in the library (dedupe)', async () => {
    h.api.youtubeSave.mockResolvedValue({ job: { id: 'j', status: 'done', trackIds: ['lib1'] }, inLibrary: 'lib1' })
    expect(await saveToLibrary(track)).toBe('lib1')
    expect(h.api.youtubeJob).not.toHaveBeenCalled()
    expect(useYoutubeSaves.getState().saved).toEqual({ abcdefghijk: 'lib1' })
  })

  it('polls the job, then toasts and records the library id', async () => {
    h.api.youtubeSave.mockResolvedValue({ job: { id: 'j', status: 'queued', trackIds: [] }, inLibrary: null })
    h.api.youtubeJob
      .mockResolvedValueOnce({ job: { id: 'j', status: 'running', progress: 0.5, trackIds: [] }, inLibrary: null })
      .mockResolvedValueOnce({ job: { id: 'j', status: 'done', progress: 1, trackIds: ['lib2'] }, inLibrary: 'lib2' })
    const p = saveToLibrary(track)
    await vi.advanceTimersByTimeAsync(1500)
    expect(useYoutubeSaves.getState().busy.abcdefghijk).toBe(0.5)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await p).toBe('lib2')
    expect(h.toasts.map((x) => x.m)).toEqual([expect.stringContaining('Saving'), expect.stringContaining('added to your library')])
    expect(useYoutubeSaves.getState().busy).toEqual({})
  })

  it('asks the server to add it to a playlist and mentions it', async () => {
    h.api.youtubeSave.mockResolvedValue({ job: { id: 'j', status: 'done', trackIds: ['lib3'] }, inLibrary: 'lib3' })
    await saveToLibrary(track, { playlistId: 'pl1', playlistName: 'Gym' })
    expect(h.api.youtubeSave).toHaveBeenCalledWith('abcdefghijk', 'pl1')
    expect(h.toasts.at(-1)!.m).toContain('Gym')
  })

  it('reports a failed job with an error toast and null', async () => {
    h.api.youtubeSave.mockResolvedValue({ job: { id: 'j', status: 'failed', error: 'sin audio', trackIds: [] }, inLibrary: null })
    expect(await saveToLibrary(track)).toBeNull()
    expect(h.toasts.at(-1)).toMatchObject({ tone: 'error' })
    expect(h.toasts.at(-1)!.m).toContain('sin audio')
  })

  it('ignores a second tap while the same song is being saved', async () => {
    h.api.youtubeSave.mockReturnValue(new Promise(() => undefined))
    void saveToLibrary(track)
    expect(await saveToLibrary(track)).toBeNull()
    expect(h.api.youtubeSave).toHaveBeenCalledTimes(1)
  })
})
