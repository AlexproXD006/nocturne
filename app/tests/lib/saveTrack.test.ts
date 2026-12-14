import { beforeEach, describe, expect, it, vi } from 'vitest'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({ trackDownload: vi.fn(), openExternal: vi.fn(async () => undefined) }))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return {
    api: { trackDownload: h.trackDownload },
    platform: { openExternal: h.openExternal },
    useSession: create(() => ({ status: 'signedIn', server: { capabilities: { trackDownload: true } } }))
  }
})

import { saveTrackMp3 } from '@/lib/saveTrack'
import { useUi } from '@/store/ui'

beforeEach(() => {
  h.trackDownload.mockReset()
  h.openExternal.mockClear()
  useUi.setState({ toasts: [] })
})

describe('saveTrackMp3', () => {
  it('asks for the MP3 link and hands it to the system browser (Downloads folder)', async () => {
    h.trackDownload.mockResolvedValue({ url: 'https://s/v1/media/download/t1?sig=x', filename: 'A - B.mp3', format: 'mp3', mimeType: 'audio/mpeg', converted: false })
    await saveTrackMp3(track('t1'))
    expect(h.trackDownload).toHaveBeenCalledWith('t1', 'mp3')
    expect(h.openExternal).toHaveBeenCalledWith('https://s/v1/media/download/t1?sig=x')
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('tells the user when the server has to convert it first', async () => {
    h.trackDownload.mockResolvedValue({ url: 'u', filename: 'x.mp3', format: 'mp3', mimeType: 'audio/mpeg', converted: true })
    await saveTrackMp3(track('t2', { title: 'Preso' }))
    expect(useUi.getState().toasts[0]?.message).toContain('Preso')
  })

  it('shows an error toast when the server refuses', async () => {
    h.trackDownload.mockRejectedValue(new Error('404'))
    await saveTrackMp3(track('t3'))
    expect(h.openExternal).not.toHaveBeenCalled()
    expect(useUi.getState().toasts[0]?.tone).toBe('error')
  })

  it('ignores streamed YouTube items (not in the library)', async () => {
    await saveTrackMp3(track('yt:abcdefghijk', { source: 'youtube' } as never))
    expect(h.trackDownload).not.toHaveBeenCalled()
  })
})
