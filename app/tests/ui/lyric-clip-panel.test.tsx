import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ApiError } from '@/api/errors'
import type { LyricClip } from '@/lib/lyricClip'
import { LyricCard } from '@/components/LyricCard'
import { useUi } from '@/store/ui'

const h = vi.hoisted(() => ({
  platform: { kind: 'web', openExternal: vi.fn(), saveOrShareImage: vi.fn() },
  trackSnippet: vi.fn(),
  renderClip: vi.fn(),
  serverDraws: false,
  encodeVideo: vi.fn(),
  can: true
}))
vi.mock('@/services', () => ({ api: { trackSnippet: h.trackSnippet, renderClip: h.renderClip }, platform: h.platform, useSession: (sel: (s: unknown) => unknown) => sel({ server: { capabilities: { clipRender: h.serverDraws } } }) }))
vi.mock('@/platform', () => ({ platform: h.platform }))
vi.mock('@/lib/encodeVideo', () => ({ canEncodeVideo: () => h.can, encodeVideo: h.encodeVideo }))
vi.mock('@/lib/brandMark', () => ({ loadMoonLoop: async () => null, loadBrandMark: async () => undefined, drawBrand: () => undefined, drawMark: () => undefined }))
vi.mock('@/lib/lyricVideo', () => ({ VIDEO_SIZE: { w: 1080, h: 1920 }, lyricVideo: () => () => undefined }))

const clip: LyricClip = { start: 12.5, seconds: 8, lines: [{ text: 'hola', start: 0.4 }] }
const snippet = { url: 'https://s/v1/media/snippet/a.mp4?sig=x', filename: 'A - B.mp4', mimeType: 'video/mp4', sizeBytes: 3 }
const user = userEvent.setup()
const open = (c: LyricClip | null = clip): void => {
  render(<LyricCard title="B" artist="A" lines={['hola']} song={{ trackId: 't1', clip: c }} onClose={() => undefined} />)
}
const pick = (name: string): Promise<void> => user.click(screen.getByRole('radio', { name }))

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(h, { can: true, serverDraws: false })
  h.platform.kind = 'web'
  h.trackSnippet.mockResolvedValue(snippet)
  h.encodeVideo.mockResolvedValue({ blob: new Blob(['v']), codec: 'h264', fps: 30 })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('fetch', vi.fn(async () => new Response('mp4')))
  URL.createObjectURL = vi.fn(() => 'blob:made')
  URL.revokeObjectURL = vi.fn()
  useUi.setState({ toasts: [] } as never)
})

describe('lyrics as a video or as audio', () => {
  it('draws the video, sends it to get the song, and saves it with its name', async () => {
    open()
    await pick('Video')
    await user.click(await screen.findByRole('button', { name: 'Create video' }))
    expect(await screen.findByLabelText('Video of B')).toHaveAttribute('src', 'blob:made')
    expect(h.encodeVideo).toHaveBeenCalledWith(expect.objectContaining({ fps: 60 }))
    // What the device could do, not what was asked for.
    expect(h.trackSnippet).toHaveBeenCalledWith('t1', { format: 'mp4', start: 12.5, seconds: 8, fps: 30, codec: 'h264' }, expect.any(Blob), expect.any(AbortSignal))
    h.platform.saveOrShareImage.mockResolvedValue('saved')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(h.platform.saveOrShareImage).toHaveBeenCalledWith(expect.objectContaining({ type: 'video/mp4' }), 'A - B.mp4', { intent: 'save', title: 'B' })
  })

  it('leaves the drawing to a server that does it, even where the device cannot', async () => {
    Object.assign(h, { serverDraws: true, can: false })
    h.renderClip.mockResolvedValue(snippet)
    open()
    await pick('Video')
    await user.click(await screen.findByRole('button', { name: 'Create video' }))
    expect(await screen.findByLabelText('Video of B')).toBeInTheDocument()
    expect(h.renderClip).toHaveBeenCalledWith('t1', { ...clip, title: 'B', artist: 'A' }, expect.any(AbortSignal))
    expect(h.encodeVideo).not.toHaveBeenCalled()
  })

  it('draws it here when the server cannot after all', async () => {
    h.serverDraws = true
    h.renderClip.mockRejectedValue(new ApiError('server', 'x', 503))
    open()
    await pick('Video')
    await user.click(await screen.findByRole('button', { name: 'Create video' }))
    expect(await screen.findByLabelText('Video of B')).toBeInTheDocument()
    expect(h.encodeVideo).toHaveBeenCalledOnce()
    expect(h.trackSnippet).toHaveBeenCalledOnce()
  })

  it('asks for the audio alone, and the apps save it with the system', async () => {
    h.platform.kind = 'android'
    h.trackSnippet.mockResolvedValue({ ...snippet, filename: 'A - B.mp3', mimeType: 'audio/mpeg' })
    open()
    await pick('Audio')
    await user.click(screen.getByRole('button', { name: 'Create audio' }))
    expect(await screen.findByLabelText('Piece of B')).toBeInTheDocument()
    expect(h.trackSnippet).toHaveBeenCalledWith('t1', { format: 'mp3', start: 12.5, seconds: 8 }, undefined, expect.any(AbortSignal))
    expect(h.encodeVideo).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(h.platform.openExternal).toHaveBeenCalledWith(snippet.url)
    h.platform.saveOrShareImage.mockResolvedValue('shared')
    await user.click(screen.getByRole('button', { name: 'Share' }))
    expect(h.platform.saveOrShareImage).toHaveBeenCalledWith(expect.objectContaining({ type: 'audio/mpeg' }), 'A - B.mp3', { intent: 'share', title: 'B' })
  })

  it('says why it cannot be done', async () => {
    open(null)
    await pick('Video')
    expect(screen.getByText(/have no times/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create video' })).toBeNull()
  })

  it('refuses more than a minute, and video on a device without an encoder', async () => {
    h.can = false
    const { unmount } = render(<LyricCard title="B" artist="A" lines={['x']} song={{ trackId: 't1', clip: { ...clip, seconds: 80 } }} onClose={() => undefined} />)
    await pick('Audio')
    expect(screen.getByText(/80 seconds and the most is 60/)).toBeInTheDocument()
    unmount()
    open()
    await pick('Video')
    expect(screen.getByText(/cannot create videos/)).toBeInTheDocument()
    await pick('Audio')
    expect(screen.getByRole('button', { name: 'Create audio' })).toBeEnabled()
  })

  it('names the line that is far from the others and leaves it out', async () => {
    const drop = vi.fn()
    const song = { trackId: 't1', clip: { ...clip, seconds: 122 }, stray: [{ text: 'far away', at: 141.1 }], onDropStray: drop }
    render(<LyricCard title="B" artist="A" lines={['x']} song={song} onClose={() => undefined} />)
    await pick('Video')
    expect(screen.getByText('far away')).toBeInTheDocument()
    expect(screen.getByText('2:21')).toBeInTheDocument()
    expect(screen.queryByText(/122 seconds/)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Leave it out' }))
    expect(drop).toHaveBeenCalledOnce()
  })

  it('goes back to the start after a failure, and after cancelling', async () => {
    const notReady = new ApiError('server', 'x', 503)
    notReady.serverCode = 'not_ready'
    h.trackSnippet.mockRejectedValueOnce(notReady)
    open()
    await pick('Audio')
    await user.click(screen.getByRole('button', { name: 'Create audio' }))
    await waitFor(() => expect(JSON.stringify(useUi.getState())).toContain('still being prepared'))
    let signal: AbortSignal | undefined
    h.trackSnippet.mockImplementationOnce((_i, _q, _b, s: AbortSignal) => {
      signal = s
      return new Promise((_r, no) => s.addEventListener('abort', () => no(new DOMException('', 'AbortError'))))
    })
    await user.click(await screen.findByRole('button', { name: 'Create audio' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(signal!.aborted).toBe(true)
    expect(await screen.findByRole('button', { name: 'Create audio' })).toBeInTheDocument()
  })

  it('is only an image when the server cannot make clips', () => {
    render(<LyricCard title="B" artist="A" lines={['hola']} onClose={() => undefined} />)
    expect(screen.queryByRole('radio')).toBeNull()
  })
})
