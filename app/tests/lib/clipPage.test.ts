import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ encodeVideo: vi.fn(), lyricVideo: vi.fn(() => () => undefined) }))
vi.mock('@/lib/encodeVideo', () => ({ encodeVideo: h.encodeVideo }))
vi.mock('@/lib/lyricVideo', () => ({ VIDEO_SIZE: { w: 1080, h: 1920 }, lyricVideo: h.lyricVideo }))
vi.mock('@/lib/brandMark', () => ({ loadMoonLoop: async () => null }))
vi.mock('@/lib/lyricCard', () => ({ ensureCardFonts: async () => undefined, loadCardImage: async () => null }))

import { work } from '@/clipPage'

const KEY = 'a'.repeat(32)
const job = { title: 'Song', artist: 'Band', start: 10, seconds: 2, lines: [{ text: 'hola', start: 0.4 }], pulse: null }
const sent = (): Array<[string, BodyInit | null | undefined]> =>
  vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [String(url), init?.body])
const card = (name: string): void => {
  const gl = { getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 1 }), getParameter: () => name }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as never)
}
const letters = vi.fn(async (_font: string, text: string) => (/[a-z…]/i.test(text) ? [{}] : []))

beforeEach(() => {
  vi.clearAllMocks()
  card('ANGLE (NVIDIA)')
  Object.defineProperty(document, 'fonts', { value: { load: letters }, configurable: true })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(job))))
  h.encodeVideo.mockResolvedValue({ blob: new Blob(['v']), codec: 'h264', fps: 60 })
})
afterEach(() => vi.restoreAllMocks())

describe('the page that draws the video on the server', () => {
  it('takes the work, draws it once the letters are in, and hands it back', async () => {
    await work(KEY)
    expect(h.lyricVideo).toHaveBeenCalledWith(expect.objectContaining({ title: 'Song', clip: { start: 10, seconds: 2, lines: job.lines } }))
    expect(letters.mock.invocationCallOrder.at(-1)).toBeLessThan(h.lyricVideo.mock.invocationCallOrder[0]!)
    expect(sent()).toEqual([[`/${KEY}/done?codec=h264&fps=60`, expect.any(Blob)]])
  })

  it.each([
    ['there is no card', () => card('Google SwiftShader'), /no graphics card/],
    ['a letter is not in the font', () => vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ ...job, title: 'Song 💿' }))), /letters missing: 💿/],
    ['the encoder fails', () => h.encodeVideo.mockRejectedValue(new Error('gone')), /gone/]
  ])('says so when %s', async (_why, given, message) => {
    given()
    await work(KEY)
    expect(sent()).toEqual([[`/${KEY}/failed`, expect.stringMatching(message)]])
  })
})
